# Asking AI engines with your own API keys

Self-hosted OpenSEO can collect AI visibility answers from ChatGPT, Claude, Gemini and Perplexity with your own API keys instead of through DataForSEO. Each engine searches the web before it answers. Google AI Overviews and AI Mode have no API, so they still come from DataForSEO, and DataForSEO stays required for collection.

Each default is the model the engine's own app serves most people, since AI visibility measures what buyers see. Set any of these environment variables. An engine without a key keeps using DataForSEO.

| Engine | Key | Default model | Override |
| --- | --- | --- | --- |
| ChatGPT | `OPENAI_API_KEY` | `gpt-6-luna` | `OPENAI_ANSWER_MODEL` |
| Claude | `ANTHROPIC_API_KEY` | `claude-sonnet-5-5` | `ANTHROPIC_ANSWER_MODEL` |
| Gemini | `GEMINI_API_KEY` | `gemini-3.8-flash` | `GEMINI_ANSWER_MODEL` |
| Perplexity | `PERPLEXITY_API_KEY` | `fast` search preset | `PERPLEXITY_ANSWER_MODEL` |

If `ANTHROPIC_API_KEY` is taken by another tool in your environment, use `ANTHROPIC_ANSWER_API_KEY` for Claude instead.

Each engine bills the key's owner directly, so the cost estimate in the tracker leaves these answers out and says so. The worker log records an estimated cost for every answer (`cost_usd=`).

Hosted OpenSEO always uses DataForSEO.

## Running a prompt list from the command line

`pnpm geo:check` asks every prompt of a CSV (`brand,prompt_id,prompt,intent,anchor`) on each engine that has a key, scores each answer for your brand and competitors, and writes one CSV row per answer with its cost:

```bash
pnpm geo:check --prompts prompts.csv --brands brands.json --runs 2 --out answers.csv
pnpm geo:check --focus diamonds --brands brands.json --limit 3
```

`brands.json` maps the CSV's brand column to the brand to score:

```json
{ "Acme": { "name": "Acme Jewellers", "domain": "acme.com", "aliases": [], "competitors": [{ "name": "Example Diamonds", "domain": "example.com" }] } }
```

`--focus diamonds` uses starter prompts about lab-grown and natural diamonds, engagement rings, loose and investment diamonds when no CSV is given, and scores well-known diamond sellers as competitors too.
