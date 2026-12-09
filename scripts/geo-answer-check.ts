/**
 * GEO answer check with the engines' own APIs: asks each prompt of a GEO
 * prompts CSV on ChatGPT, Claude, Gemini and Perplexity with web search on,
 * scores each answer for the client's brand and competitors, and writes one
 * row per answer in the scoring matrix's Log columns, plus what it cost.
 *
 *   pnpm geo:check --prompts prompts.csv --brands brands.json --out log.csv
 *   pnpm geo:check --focus diamonds --brands brands.json --out log.csv
 *
 * Options: --engines chatgpt,claude (default: every engine with a key set),
 * --runs 2, --country DE, --limit 5 (first prompts only, for a cheap test).
 * Keys come from the environment or .env.local: OPENAI_API_KEY,
 * ANTHROPIC_API_KEY, GEMINI_API_KEY, PERPLEXITY_API_KEY.
 *
 * brands.json maps the CSV's brand column to the brand it scores:
 *   { "CFC": { "name": "CFC Diamonds", "domain": "cfcdiamonds.com",
 *     "aliases": ["CFC Cortis Fine Capital"],
 *     "competitors": [{ "name": "GILARDY", "domain": "" }] } }
 * With --focus, the preset's typical competitors are scored too.
 */
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import Papa from "papaparse";
import { z } from "zod";
import {
  askDirect,
  directAnswerEngines,
  DirectAnswerError,
  type DirectAnswer,
} from "@/server/features/ai-visibility/providers/directAnswers";
import {
  aiMentionSpans,
  matchAiBrand,
  ownedAiDomain,
} from "@/server/features/ai-visibility/services/aiVisibilityMatching";
import { AI_ENGINE_LABELS, type AiEngine } from "@/shared/ai-visibility";
import { FOCUS_PRESETS, type FocusPresetId } from "@/shared/focus-presets";
import { loadLocalEnv, parseArgs } from "./cli-utils";

const brandSchema = z.object({
  name: z.string().min(1),
  domain: z.string(),
  aliases: z.array(z.string()).default([]),
  competitors: z
    .array(z.object({ name: z.string().min(1), domain: z.string() }))
    .default([]),
});
const brandsSchema = z.record(z.string(), brandSchema);
const promptRowSchema = z.object({
  brand: z.string(),
  prompt_id: z.string(),
  prompt: z.string().min(1),
  intent: z.string().default(""),
  anchor: z.string().default(""),
});
type PromptRow = z.infer<typeof promptRowSchema>;
type Brand = z.infer<typeof brandSchema>;

const CONCURRENCY = 4;

async function main() {
  loadLocalEnv();
  const args = parseArgs(process.argv.slice(2));
  const focus = args.focus as FocusPresetId | undefined;
  if (focus && !(focus in FOCUS_PRESETS))
    throw new Error(`Unknown --focus ${focus}`);
  const preset = focus ? FOCUS_PRESETS[focus] : null;
  if (!args.brands) throw new Error("--brands brands.json is required.");
  const brands = brandsSchema.parse(
    JSON.parse(readFileSync(args.brands, "utf8")),
  );

  let prompts: PromptRow[];
  if (args.prompts) {
    const csv = Papa.parse<Record<string, string>>(
      readFileSync(args.prompts, "utf8"),
      { header: true, skipEmptyLines: true },
    );
    prompts = csv.data.map((row) => promptRowSchema.parse(row));
  } else if (preset) {
    // Starter prompts, scored for every brand in brands.json.
    prompts = Object.keys(brands).flatMap((brand) =>
      preset.starterPrompts.map((starter, index) => ({
        brand,
        prompt_id: `${focus}-${index + 1}`,
        prompt: starter.text,
        intent: starter.topic,
        anchor: "",
      })),
    );
  } else throw new Error("Pass --prompts prompts.csv or --focus diamonds.");
  if (args.limit) prompts = prompts.slice(0, Number(args.limit));

  const available = await directAnswerEngines();
  const engines = (
    args.engines ? (args.engines.split(",") as AiEngine[]) : available
  ).filter((engine) => {
    if (available.includes(engine)) return true;
    console.warn(`Skipping ${engine}: its API key is not set.`);
    return false;
  });
  if (!engines.length) throw new Error("No engine has an API key set.");
  const runs = Number(args.runs ?? 1);
  const country = args.country ?? "DE";

  const jobs = prompts.flatMap((prompt) =>
    engines.flatMap((engine) =>
      Array.from({ length: runs }, (_, run) => ({
        prompt,
        engine,
        run: run + 1,
      })),
    ),
  );
  console.log(
    `${jobs.length} answers: ${prompts.length} prompts x ${engines.length} engines x ${runs} runs`,
  );
  const rows: Record<string, string | number>[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++];
        const brand = brands[job.prompt.brand];
        if (!brand) {
          console.warn(`No brands.json entry for ${job.prompt.brand}`);
          continue;
        }
        const competitors = [
          ...brand.competitors,
          ...(preset?.competitors ?? []),
        ];
        try {
          const answer = await askWithRetry(
            job.engine,
            job.prompt.prompt,
            country,
          );
          rows.push(scoreRow(job, brand, competitors, answer));
          console.log(
            `${job.prompt.prompt_id} ${job.engine} #${job.run} $${answer.costUsd ?? "?"}`,
          );
        } catch (error) {
          console.warn(
            `${job.prompt.prompt_id} ${job.engine} #${job.run} failed:`,
            error instanceof Error ? error.message : error,
          );
          rows.push({
            ...baseRow(job, brand),
            notes: `failed: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
    }),
  );

  rows.sort(
    (a, b) =>
      String(a.prompt_id).localeCompare(String(b.prompt_id)) ||
      String(a.engine).localeCompare(String(b.engine)) ||
      Number(a.run_no) - Number(b.run_no),
  );
  const out =
    args.out ?? `geo-answers-${new Date().toISOString().slice(0, 10)}.csv`;
  writeFileSync(out, Papa.unparse(rows));
  printSummary(rows, engines);
  console.log(`Wrote ${rows.length} rows to ${out}`);
}

/** A rate limit or an outage is asked again, after a pause, up to 3 times. */
async function askWithRetry(
  engine: AiEngine,
  prompt: string,
  country: string,
): Promise<DirectAnswer> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await askDirect(engine, prompt, country);
    } catch (error) {
      if (
        !(error instanceof DirectAnswerError && error.retryable) ||
        attempt >= 3
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 5_000 * attempt));
    }
  }
}

function baseRow(
  job: { prompt: PromptRow; engine: AiEngine; run: number },
  brand: Brand,
) {
  const { prompt } = job;
  // As in the scoring matrix: brand prompts and comparisons naming the
  // client do not count toward mention rates.
  const namesClient =
    aiMentionSpans(prompt.prompt, [brand.name, ...brand.aliases]).length > 0;
  const countsForRates =
    prompt.intent === "Brand" || (prompt.intent === "Comparison" && namesClient)
      ? "No"
      : "Yes";
  return {
    run_date: new Date().toISOString().slice(0, 10),
    wave: "qerberos-engine",
    brand: prompt.brand,
    prompt_id: prompt.prompt_id,
    prompt: prompt.prompt,
    intent: prompt.intent,
    anchor: prompt.anchor,
    counts_for_rates: countsForRates,
    engine: AI_ENGINE_LABELS[job.engine],
    run_no: job.run,
    web_search_on: "Yes",
    logged_out: "API",
  };
}

function scoreRow(
  job: { prompt: PromptRow; engine: AiEngine; run: number },
  brand: Brand,
  competitors: { name: string; domain: string }[],
  answer: DirectAnswer,
) {
  const own = [brand.name, ...brand.aliases]
    .map((name) =>
      matchAiBrand(answer, { name, domain: brand.domain, own: true }),
    )
    .reduce((a, b) => ({
      mentioned: a.mentioned || b.mentioned,
      cited: a.cited || b.cited,
      firstMention:
        a.firstMention === null
          ? b.firstMention
          : b.firstMention === null
            ? a.firstMention
            : Math.min(a.firstMention, b.firstMention),
    }));
  const named = competitors
    .map((competitor) => ({
      ...competitor,
      ...matchAiBrand(answer, { ...competitor, own: false }),
    }))
    .filter((competitor) => competitor.mentioned);
  const mentions = [
    ...(own.firstMention === null ? [] : [own.firstMention]),
    ...named.map((competitor) => competitor.firstMention ?? Infinity),
  ].sort((a, b) => a - b);
  const ownUrls = answer.citations.filter(
    (citation) => brand.domain && ownedAiDomain(citation.domain, brand.domain),
  );
  const thirdParty = answer.citations.filter((c) => !ownUrls.includes(c));
  return {
    ...baseRow(job, brand),
    brand_mentioned: own.mentioned ? "Yes" : "No",
    position:
      own.firstMention === null ? "" : mentions.indexOf(own.firstMention) + 1,
    list_length: mentions.length,
    own_url_cited: ownUrls.length ? "Yes" : "No",
    own_urls: ownUrls.map((c) => c.url).join("; "),
    third_party_urls: thirdParty.map((c) => c.url).join("; "),
    competitors_named: named.map((c) => c.name).join("; "),
    competitor_count: named.length,
    cost_usd: answer.costUsd ?? "",
    answer: answer.answerMarkdown ?? "",
  };
}

function printSummary(
  rows: Record<string, string | number>[],
  engines: AiEngine[],
) {
  let total = 0;
  for (const engine of engines) {
    const label = AI_ENGINE_LABELS[engine];
    const answered = rows.filter(
      (row) => row.engine === label && row.cost_usd !== undefined,
    );
    const costs = answered
      .map((row) => row.cost_usd)
      .filter((cost): cost is number => typeof cost === "number");
    const sum = costs.reduce((a, b) => a + b, 0);
    total += sum;
    const counted = answered.filter((row) => row.counts_for_rates === "Yes");
    const mentioned = counted.filter((row) => row.brand_mentioned === "Yes");
    console.log(
      `${label}: ${answered.length} answers, $${sum.toFixed(4)} ($${(sum / Math.max(costs.length, 1)).toFixed(4)} per answer), mentioned in ${mentioned.length}/${counted.length}`,
    );
  }
  console.log(`Total cost: $${total.toFixed(4)}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
