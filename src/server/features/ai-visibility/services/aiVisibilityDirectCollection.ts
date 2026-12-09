import { asAppError } from "@/server/lib/errors";
import { getIsoCountryCode } from "@/shared/keyword-locations";
import { AiVisibilityRepository as repo } from "../repositories/AiVisibilityRepository";
import { askDirect, DirectAnswerError } from "../providers/directAnswers";
import {
  AI_ANSWER_ATTEMPTS,
  runBrands,
  saveAiAnswer,
  waitBeforeRetry,
  type AiLiveTask,
  type AiRunMarket,
} from "./aiVisibilityCollection";

// A workflow step body, like those in aiVisibilityCollection.ts.

/**
 * Asks each answer of a batch through the engine's own API with this
 * deployment's key, so DataForSEO neither answers nor bills it, and saves
 * each answer as it arrives. A rate limit or an engine outage is asked again,
 * up to AI_ANSWER_ATTEMPTS.
 */
export async function collectAiDirectBatch(
  runId: string,
  market: AiRunMarket,
  tasks: AiLiveTask[],
): Promise<void> {
  const brands = await runBrands(runId);
  if (!brands) return;
  const country = getIsoCountryCode(market.locationCode);
  await Promise.all(
    tasks.map(async (task) => {
      for (let attempt = 1; ; attempt++) {
        try {
          const answer = await askDirect(task.engine, task.prompt, country);
          // The engine bills the key's owner; the log keeps what it cost.
          console.info(
            `[ai-visibility] ${runId} direct answer ${task.tag} ${task.engine} cost_usd=${answer.costUsd ?? "unknown"}`,
          );
          await saveAiAnswer(task.tag, answer, brands);
          return;
        } catch (cause) {
          if (
            cause instanceof DirectAnswerError &&
            cause.retryable &&
            attempt < AI_ANSWER_ATTEMPTS
          ) {
            await waitBeforeRetry();
            continue;
          }
          console.warn(
            `[ai-visibility] ${runId} direct answer ${task.tag} failed:`,
            cause,
          );
          const code = asAppError(cause)?.code ?? "INTERNAL_ERROR";
          await repo.failPendingObservations(runId, code, [task.tag]);
          return;
        }
      }
    }),
  );
}
