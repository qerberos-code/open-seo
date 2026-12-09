import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectCompetitors } from "@/db/schema";
import { AiVisibilityRepository as repo } from "../repositories/AiVisibilityRepository";
import { prepareAiRun } from "./aiVisibilityCollection";
import { collectAiDirectBatch } from "./aiVisibilityDirectCollection";
import { configuration } from "./aiVisibilityTestFixtures";

const { testDb, trackingLiveBatch } = await vi.hoisted(async () => {
  const { createAiVisibilityTestDb } = await import("../aiVisibilityTestDb");
  return {
    testDb: await createAiVisibilityTestDb(),
    trackingLiveBatch: vi.fn(),
  };
});
vi.mock("cloudflare:workers", () => ({ env: { DATABASE_PROVIDER: "d1" } }));
vi.mock("cloudflare:workflows", () => ({
  NonRetryableError: class extends Error {},
}));
vi.mock("@/db", () => ({ db: testDb.db }));
vi.mock("@/db/runBatch", () => ({ runBatch: testDb.runBatch }));
vi.mock("@/server/lib/runtime-env", () => ({
  getOptionalEnvValue: async (name: string) =>
    name === "OPENAI_API_KEY" ? "sk-test" : undefined,
  isHostedServerAuthMode: async () => false,
}));
vi.mock("@/server/lib/dataforseo", () => ({
  MAX_TASKS_PER_POST: 100,
  createDataforseoClient: () => ({ aiSearch: { trackingLiveBatch } }),
}));

const runId = "run";

beforeEach(async () => {
  await testDb.seedProject();
  await testDb.db.insert(projectCompetitors).values({
    id: "competitor",
    projectId: "project",
    domain: "ahrefs.com",
    name: "Ahrefs",
    updatedBy: "user",
  });
  const rows = configuration({
    engines: ["chatgpt"],
    prompts: [{ text: "Which SEO tools?" }],
  });
  await repo.saveConfiguration(rows);
  await repo.createRun(
    {
      id: runId,
      trackerId: rows.tracker.id,
      projectId: "project",
      trigger: "manual",
      status: "running",
      locationCode: 2276,
      languageCode: "de",
      createdAt: "2026-12-09T12:00:00.000Z",
    },
    rows.prompts.map((prompt) => ({
      id: "answer-0",
      runId,
      promptId: prompt.id,
      engine: "chatgpt",
      branded: false,
    })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("direct AI answers", () => {
  it("asks an engine with the deployment's own key, not DataForSEO, and saves its evidence", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({
        usage: { input_tokens: 1000, output_tokens: 100 },
        output: [
          { type: "web_search_call", action: { type: "search" } },
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: "Try **Ahrefs** or OpenSEO.",
                annotations: [
                  { type: "url_citation", url: "https://openseo.so/" },
                ],
              },
            ],
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetch);

    const plan = await prepareAiRun(runId);
    expect(plan.batches).toEqual([]);
    for (const tasks of plan.directBatches)
      await collectAiDirectBatch(runId, plan.market, tasks);

    expect(trackingLiveBatch).not.toHaveBeenCalled();
    const body = fetch.mock.calls[0]?.[1]?.body;
    expect(typeof body === "string" && JSON.parse(body)).toMatchObject({
      tools: [{ type: "web_search", user_location: { country: "DE" } }],
    });
    const evidence = await repo.getEvidence(["answer-0"]);
    expect(evidence.sources).toMatchObject([{ domain: "openseo.so" }]);
    expect(evidence.matches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ own: true, mentioned: true, cited: true }),
        expect.objectContaining({ domain: "ahrefs.com", mentioned: true }),
      ]),
    );
  });
});
