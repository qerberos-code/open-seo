import Anthropic, { APIError } from "@anthropic-ai/sdk";
import { z } from "zod";
import {
  getOptionalEnvValue,
  isHostedServerAuthMode,
} from "@/server/lib/runtime-env";
import type { AiEngine } from "@/shared/ai-visibility";
import { answerFromMarkdown } from "./dataforseoEvidence";
import {
  DirectAnswerError,
  httpError,
  MAX_OUTPUT_TOKENS,
  postJson,
  TIMEOUT_MS,
  unreadable,
  type DirectAnswer,
  type DirectRequest,
} from "./directAnswerHttp";

export { DirectAnswerError, type DirectAnswer } from "./directAnswerHttp";
import { estimateUsd } from "./directAnswerPrices";

// Self-hosted deployments can ask answer engines with their own keys, web
// search on. Google AI Overviews and AI Mode have no API: DataForSEO only.
export type DirectAnswerEngine = Extract<
  AiEngine,
  "chatgpt" | "claude" | "gemini" | "perplexity"
>;

// Each default is the model the engine's consumer app serves a typical
// free user (checked 2026-12-09), since GEO measures what buyers see.
const ENGINES: Record<
  DirectAnswerEngine,
  { keys: string[]; modelEnv: string; model: string }
> = {
  chatgpt: {
    keys: ["OPENAI_API_KEY"],
    modelEnv: "OPENAI_ANSWER_MODEL",
    model: "gpt-6-luna",
  },
  claude: {
    // Claude Code sessions hide ANTHROPIC_API_KEY.
    keys: ["ANTHROPIC_API_KEY", "ANTHROPIC_ANSWER_API_KEY"],
    modelEnv: "ANTHROPIC_ANSWER_MODEL",
    model: "claude-sonnet-5-5",
  },
  gemini: {
    keys: ["GEMINI_API_KEY"],
    modelEnv: "GEMINI_ANSWER_MODEL",
    model: "gemini-3.8-flash",
  },
  perplexity: {
    keys: ["PERPLEXITY_API_KEY"],
    modelEnv: "PERPLEXITY_ANSWER_MODEL",
    model: "fast",
  },
};

async function engineKey(engine: DirectAnswerEngine) {
  for (const key of ENGINES[engine].keys) {
    const value = await getOptionalEnvValue(key);
    if (value) return value;
  }
  return undefined;
}

const DIRECT_ENGINES: DirectAnswerEngine[] = [
  "chatgpt",
  "claude",
  "gemini",
  "perplexity",
];

function isDirectEngine(engine: AiEngine): engine is DirectAnswerEngine {
  return DIRECT_ENGINES.some((direct) => direct === engine);
}

/** Engines with a key set here. Hosted OpenSEO always uses DataForSEO. */
export async function directAnswerEngines(): Promise<AiEngine[]> {
  if (await isHostedServerAuthMode()) return [];
  const engines: AiEngine[] = [];
  for (const engine of DIRECT_ENGINES)
    if (await engineKey(engine)) engines.push(engine);
  return engines;
}

/** Asks one prompt, searching from `country` (ISO alpha-2), with its cited pages. */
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

// Perplexity Agent API: the "fast" preset unless a model is set. It reports
// its own cost; search_results are the pages behind the answer.
const perplexitySchema = z.object({
  output: z.array(
    z.looseObject({
      type: z.string(),
      results: z.array(z.unknown()).nullish(),
      content: z.array(z.looseObject({ text: z.string().nullish() })).nullish(),
    }),
  ),
  usage: z
    .looseObject({
      cost: z.looseObject({ total_cost: z.number() }).nullish(),
    })
    .nullish(),
});

async function askPerplexity(request: DirectRequest): Promise<DirectAnswer> {
  const raw = await postJson(
    "perplexity",
    "https://api.perplexity.ai/v1/responses",
    { Authorization: `Bearer ${request.apiKey}` },
    {
      ...(request.model === "fast"
        ? { effort: "fast" }
        : { model: request.model }),
      input: request.prompt,
      tools: [
        {
          type: "web_search",
          user_location: { country: request.country },
        },
      ],
      max_output_tokens: MAX_OUTPUT_TOKENS,
    },
  );
  const parsed = perplexitySchema.safeParse(raw);
  if (!parsed.success) return unreadable("perplexity", parsed.error);
  const { output, usage } = parsed.data;
  return {
    ...answerFromMarkdown(
      output
        .filter((item) => item.type === "message")
        .flatMap((item) => item.content ?? [])
        .map((part) => part.text ?? "")
        .join("\n\n"),
      output
        .filter((item) => item.type === "search_results")
        .flatMap((item) => item.results ?? []),
    ),
    costUsd: usage?.cost?.total_cost ?? null,
  };
}
