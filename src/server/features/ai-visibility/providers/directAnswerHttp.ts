import type { z } from "zod";
import { AppError } from "@/server/lib/errors";
import type { AiEngine } from "@/shared/ai-visibility";
import type { ErrorCode } from "@/shared/error-codes";
import type { ParsedAiAnswer } from "./dataforseoEvidence";

// What every direct engine call shares: its request, errors and HTTP call.

/** An answer with what asking for it cost, when that is known. */
export type DirectAnswer = ParsedAiAnswer & { costUsd: number | null };

/** Room for a full answer; reasoning models count their reasoning here too. */
export const MAX_OUTPUT_TOKENS = 8192;
export const TIMEOUT_MS = 120_000;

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

export function httpError(engine: AiEngine, status: number, body: string) {
  const message = `${engine} answered HTTP ${status}: ${body.slice(0, 300)}`;
  if (status === 429)
    return new DirectAnswerError("RATE_LIMITED", message, true);
  if (status >= 500)
    return new DirectAnswerError("UPSTREAM_UNAVAILABLE", message, true);
  return new DirectAnswerError("INTERNAL_ERROR", message, false);
}

export interface DirectRequest {
  apiKey: string;
  model: string;
  prompt: string;
  country: string;
}

export async function postJson(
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

export function unreadable(engine: AiEngine, error: z.ZodError): never {
  throw new DirectAnswerError(
    "INTERNAL_ERROR",
    `${engine} returned an answer we could not read: ${error.message.slice(0, 300)}`,
    false,
  );
}
