/**
 * List prices in USD (checked 2026-12-09): per 1M input and output tokens,
 * and per web search the engine runs. An answer's cost is estimated from the
 * usage its response reports. A model missing here has no estimate.
 */
const PRICES: Record<
  string,
  { input: number; output: number; search: number }
> = {
  "gpt-6-luna": { input: 0.1, output: 0.5, search: 0.01 },
  "gpt-6.2-sol": { input: 2, output: 10, search: 0.01 },
  "gpt-6.2-astra": { input: 8, output: 40, search: 0.01 },
  "claude-opus-5-5": { input: 4, output: 20, search: 0.01 },
  "claude-sonnet-5-5": { input: 2, output: 10, search: 0.01 },
  // Through 2026-12-31; the first 5,000 searches a month are free, so the
  // search price here is the most it costs.
  "gemini-3.8-flash": { input: 0.75, output: 3.75, search: 0.014 },
};

export function estimateUsd(
  model: string,
  usage: { input: number; output: number; searches: number },
): number | null {
  const price = PRICES[model];
  if (!price) return null;
  const usd =
    (usage.input * price.input + usage.output * price.output) / 1e6 +
    usage.searches * price.search;
  return Math.round(usd * 1e6) / 1e6;
}
