import Anthropic, { APIError } from "@anthropic-ai/sdk";
import { z } from "zod";
import { AppError } from "@/server/lib/errors";
import {
  getOptionalEnvValue,
  isHostedServerAuthMode,
} from "@/server/lib/runtime-env";
import type { AiEngine } from "@/shared/ai-visibility";
import type { ErrorCode } from "@/shared/error-codes";
import { answerFromMarkdown, type ParsedAiAnswer } from "./dataforseoEvidence";
import { estimateUsd } from "./directAnswerPrices";

/**
 * Self-hosted deployments can ask the answer engines themselves, with their
 * own API keys, instead of buying each answer through DataForSEO. Every engine
 * here searches the web before it answers, like the consumer apps do. Google
 * AI Overviews and AI Mode have no API and always come from DataForSEO.
 */
export type DirectAnswerEngine = Extract<
  AiEngine,
  "chatgpt" | "claude" | "gemini" | "perplexity"
>;

const ENGINES: Record<
  DirectAnswerEngine,
  { keys: string[]; modelEnv: string; model: string }
> = {
  chatgpt: {
    keys: ["OPENAI_API_KEY"],
    modelEnv: "OPENAI_ANSWER_MODEL",
    model: "gpt-6.2-sol",
  },
  claude: {
    // Claude Code sessions hide ANTHROPIC_API_KEY, so the answer checker
    // also reads its own name for the key.
    keys: ["ANTHROPIC_API_KEY", "ANTHROPIC_ANSWER_API_KEY"],
    modelEnv: "ANTHROPIC_ANSWER_MODEL",
    model: "claude-opus-5-5",
  },
  gemini: {
    keys: ["GEMINI_API_KEY"],
    modelEnv: "GEMINI_ANSWER_MODEL",
    model: "gemini-3.8-flash",
  },
  perplexity: {
    keys: ["PERPLEXITY_API_KEY"],
    modelEnv: "PERPLEXITY_ANSWER_MODEL",
    model: "sonar-pro",
  },
};

async function engineKey(engine: DirectAnswerEngine) {
  for (const key of ENGINES[engine].keys) {
    const value = await getOptionalEnvValue(key);
    if (value) return value;
  }
  return undefined;
}

/** An answer with what asking for it cost, when that is known. */
export type DirectAnswer = ParsedAiAnswer & { costUsd: number | null };

/** Room for a full answer; reasoning models count their reasoning here too. */
const MAX_OUTPUT_TOKENS = 8192;
const TIMEOUT_MS = 120_000;

const DIRECT_ENGINES: DirectAnswerEngine[] = [
  "chatgpt",
  "claude",
  "gemini",
  "perplexity",
];

function isDirectEngine(engine: AiEngine): engine is DirectAnswerEngine {
  return DIRECT_ENGINES.some((direct) => direct === engine);
}

/**
 * Engines this deployment answers with its own keys. Hosted OpenSEO bills
 * every answer in credits, so it always uses DataForSEO.
 */
export async function directAnswerEngines(): Promise<AiEngine[]> {
  if (await isHostedServerAuthMode()) return [];
  const engines: AiEngine[] = [];
  for (const engine of DIRECT_ENGINES)
    if (await engineKey(engine)) engines.push(engine);
  return engines;
}

/** An engine call that failed, and whether asking again may succeed. */
export class DirectAnswerError extends AppError {
  constructor(
    code: ErrorCode,
    message: string,
    public readonly retryable: boolean,
  ) {
    super(code, message);
  }
}

function httpError(engine: AiEngine, status: number, body: string) {
  const message = `${engine} answered HTTP ${status}: ${body.slice(0, 300)}`;
  if (status === 429)
    return new DirectAnswerError("RATE_LIMITED", message, true);
  if (status >= 500)
    return new DirectAnswerError("UPSTREAM_UNAVAILABLE", message, true);
  return new DirectAnswerError("INTERNAL_ERROR", message, false);
}

/**
 * Asks one engine one prompt with web search on, searching from `country`
 * (ISO 3166-1 alpha-2), and returns the answer with the pages it cites.
 */
export async function askDirect(
  engine: AiEngine,
  prompt: string,
  country: string,
): Promise<DirectAnswer> {
  if (!isDirectEngine(engine))
    throw new DirectAnswerError(
      "INTERNAL_ERROR",
      `${engine} has no direct API`,
      false,
    );
  const { keys, modelEnv, model } = ENGINES[engine];
  const apiKey = await engineKey(engine);
  if (!apiKey)
    throw new DirectAnswerError(
      "INTERNAL_ERROR",
      `${keys.join(" or ")} is not set`,
      false,
    );
  const request = {
    apiKey,
    model: (await getOptionalEnvValue(modelEnv)) ?? model,
    prompt,
    country: country.toUpperCase(),
  };
  switch (engine) {
    case "chatgpt":
      return askOpenAi(request);
    case "claude":
      return askClaude(request);
    case "gemini":
      return askGemini(request);
    case "perplexity":
      return askPerplexity(request);
  }
}

interface DirectRequest {
  apiKey: string;
  model: string;
  prompt: string;
  country: string;
}

async function postJson(
  engine: AiEngine,
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (cause) {
    throw new DirectAnswerError(
      "UPSTREAM_UNAVAILABLE",
      `${engine} could not be reached: ${String(cause)}`,
      false,
    );
  }
  if (!response.ok)
    throw httpError(engine, response.status, await response.text());
  return response.json();
}

function unreadable(engine: AiEngine, error: z.ZodError): never {
  throw new DirectAnswerError(
    "INTERNAL_ERROR",
    `${engine} returned an answer we could not read: ${error.message.slice(0, 300)}`,
    false,
  );
}

// OpenAI Responses API with the hosted web search tool. The answer is the
// message item; its url_citation annotations are the cited pages.
const openAiSchema = z.object({
  usage: z
    .looseObject({ input_tokens: z.number(), output_tokens: z.number() })
    .nullish(),
  output: z.array(
    z.looseObject({
      type: z.string(),
      action: z.looseObject({ type: z.string() }).nullish(),
      content: z
        .array(
          z.looseObject({
            type: z.string(),
            text: z.string().optional(),
            annotations: z.array(z.unknown()).optional(),
          }),
        )
        .optional(),
    }),
  ),
});

async function askOpenAi(request: DirectRequest): Promise<DirectAnswer> {
  const raw = await postJson(
    "chatgpt",
    "https://api.openai.com/v1/responses",
    { Authorization: `Bearer ${request.apiKey}` },
    {
      model: request.model,
      input: request.prompt,
      tools: [
        {
          type: "web_search",
          user_location: { type: "approximate", country: request.country },
        },
      ],
      max_output_tokens: MAX_OUTPUT_TOKENS,
    },
  );
  const parsed = openAiSchema.safeParse(raw);
  if (!parsed.success) return unreadable("chatgpt", parsed.error);
  const parts = parsed.data.output
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? [])
    .filter((part) => part.type === "output_text");
  const { usage, output } = parsed.data;
  return {
    ...answerFromMarkdown(
      parts.map((part) => part.text ?? "").join("\n\n"),
      parts.flatMap((part) => part.annotations ?? []),
    ),
    costUsd: usage
      ? estimateUsd(request.model, {
          input: usage.input_tokens,
          output: usage.output_tokens,
          searches: output.filter(
            (item) =>
              item.type === "web_search_call" && item.action?.type === "search",
          ).length,
        })
      : null,
  };
}

// Claude Messages API with the web search server tool. The pages the answer
// cites are the citations on its text blocks.
async function askClaude(request: DirectRequest): Promise<DirectAnswer> {
  const client = new Anthropic({
    apiKey: request.apiKey,
    timeout: TIMEOUT_MS,
    maxRetries: 0,
  });
  const messages: Anthropic.MessageParam[] = [
    { role: "user", content: request.prompt },
  ];
  const text: string[] = [];
  const sources: { url: string; title: string | null }[] = [];
  const usage = { input: 0, output: 0, searches: 0 };
  // A long search turn can pause; sending the turn back lets it finish.
  for (let turn = 0; turn < 3; turn++) {
    let response: Anthropic.Message;
    try {
      response = await client.messages.create({
        model: request.model,
        max_tokens: MAX_OUTPUT_TOKENS,
        tools: [
          {
            type: "web_search_20260318",
            name: "web_search",
            user_location: { type: "approximate", country: request.country },
          },
        ],
        messages,
      });
    } catch (cause) {
      if (cause instanceof APIError && typeof cause.status === "number")
        throw httpError("claude", cause.status, cause.message);
      throw new DirectAnswerError(
        "UPSTREAM_UNAVAILABLE",
        `claude could not be reached: ${String(cause)}`,
        false,
      );
    }
    usage.input +=
      response.usage.input_tokens +
      (response.usage.cache_creation_input_tokens ?? 0) +
      (response.usage.cache_read_input_tokens ?? 0);
    usage.output += response.usage.output_tokens;
    usage.searches += response.usage.server_tool_use?.web_search_requests ?? 0;
    for (const block of response.content) {
      if (block.type !== "text") continue;
      text.push(block.text);
      for (const citation of block.citations ?? [])
        if (citation.type === "web_search_result_location")
          sources.push({ url: citation.url, title: citation.title });
    }
    if (response.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: response.content });
  }
  return {
    ...answerFromMarkdown(text.join(""), sources),
    costUsd: estimateUsd(request.model, usage),
  };
}

// Gemini generateContent with Google Search grounding. Its grounding chunks
// are the cited pages: each uri is a Google redirect and each title is the
// page's domain, so the domain stands in for the page.
const geminiSchema = z.object({
  candidates: z
    .array(
      z.looseObject({
        content: z
          .looseObject({
            parts: z
              .array(z.looseObject({ text: z.string().optional() }))
              .optional(),
          })
          .optional(),
        groundingMetadata: z
          .looseObject({
            webSearchQueries: z.array(z.string()).nullish(),
            groundingChunks: z
              .array(
                z.looseObject({
                  web: z
                    .looseObject({
                      uri: z.string().optional(),
                      title: z.string().optional(),
                    })
                    .optional(),
                }),
              )
              .optional(),
          })
          .optional(),
      }),
    )
    .optional(),
  usageMetadata: z
    .looseObject({
      promptTokenCount: z.number().nullish(),
      candidatesTokenCount: z.number().nullish(),
      thoughtsTokenCount: z.number().nullish(),
      toolUsePromptTokenCount: z.number().nullish(),
    })
    .nullish(),
});

async function askGemini(request: DirectRequest): Promise<DirectAnswer> {
  const raw = await postJson(
    "gemini",
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(request.model)}:generateContent`,
    { "x-goog-api-key": request.apiKey },
    {
      contents: [{ role: "user", parts: [{ text: request.prompt }] }],
      tools: [{ google_search: {} }],
      generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS },
    },
  );
  const parsed = geminiSchema.safeParse(raw);
  if (!parsed.success) return unreadable("gemini", parsed.error);
  const candidate = parsed.data.candidates?.[0];
  const sources = (candidate?.groundingMetadata?.groundingChunks ?? []).flatMap(
    ({ web }) => {
      if (!web?.uri) return [];
      const domain = web.title?.trim().toLowerCase();
      const redirect = web.uri.includes("vertexaisearch.cloud.google.com");
      return [
        redirect && domain && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)
          ? { url: `https://${domain}/`, title: domain }
          : { url: web.uri, title: web.title ?? null },
      ];
    },
  );
  const usage = parsed.data.usageMetadata;
  return {
    ...answerFromMarkdown(
      (candidate?.content?.parts ?? []).map((part) => part.text ?? "").join(""),
      sources,
    ),
    costUsd: usage
      ? estimateUsd(request.model, {
          input:
            (usage.promptTokenCount ?? 0) +
            (usage.toolUsePromptTokenCount ?? 0),
          output:
            (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
          searches: candidate?.groundingMetadata?.webSearchQueries?.length ?? 0,
        })
      : null,
  };
}

// Perplexity Sonar: search_results are the pages behind the answer.
const perplexitySchema = z.object({
  choices: z.array(
    z.looseObject({
      message: z.looseObject({ content: z.string().nullish() }),
    }),
  ),
  search_results: z.array(z.unknown()).nullish(),
  citations: z.array(z.string()).nullish(),
  // Perplexity reports each request's cost itself.
  usage: z
    .looseObject({
      cost: z.looseObject({ total_cost: z.number() }).nullish(),
    })
    .nullish(),
});

async function askPerplexity(request: DirectRequest): Promise<DirectAnswer> {
  const raw = await postJson(
    "perplexity",
    "https://api.perplexity.ai/chat/completions",
    { Authorization: `Bearer ${request.apiKey}` },
    {
      model: request.model,
      messages: [{ role: "user", content: request.prompt }],
      max_tokens: MAX_OUTPUT_TOKENS,
      web_search_options: { user_location: { country: request.country } },
    },
  );
  const parsed = perplexitySchema.safeParse(raw);
  if (!parsed.success) return unreadable("perplexity", parsed.error);
  const { choices, search_results, citations, usage } = parsed.data;
  return {
    ...answerFromMarkdown(
      choices[0]?.message.content ?? "",
      search_results?.length
        ? search_results
        : (citations ?? []).map((url) => ({ url })),
    ),
    costUsd: usage?.cost?.total_cost ?? null,
  };
}
