import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { respondError } from "@/lib/error-response";
import { ErrorRetryableSchema } from "@/lib/schemas";
import type { Added } from "./size";

/** StorageLimitError stops a write that would pass a storage limit. */
export class StorageLimitError extends Error {
  constructor() {
    super("The write would pass a storage limit.");
    this.name = "StorageLimitError";
  }
}

/** PlannedWrite stops a write that has room, before its first batch. */
export class PlannedWrite extends Error {
  constructor(readonly plan: Added) {
    super("The write takes more than one batch.");
    this.name = "PlannedWrite";
  }
}

/** Finds an error of a class in `error` or its causes. The engine may wrap it. */
function findCause<T extends Error>(
  error: unknown,
  type: abstract new (...args: never[]) => T,
): T | undefined {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof type) return cause;
  }
}

/** Whether a write failed at a storage limit. */
export function isStorageLimitError(error: unknown): boolean {
  return findCause(error, StorageLimitError) !== undefined;
}

/** The plan of a write that was stopped before its first batch, if it was. */
export function plannedWrite(error: unknown): Added | undefined {
  return findCause(error, PlannedWrite)?.plan;
}

/**
 * The body of a refused write. The code is one that published clients know: a
 * new one would break those that list them all. The reason tells it apart.
 */
export const storageLimitError = {
  code: "PAYLOAD_TOO_LARGE",
  reason: "STORAGE_LIMIT_EXCEEDED",
  message:
    "Nothing from this request was stored: it would pass the storage limit of the world, or of all worlds of the account together. Deleted worlds count until they are purged. Write less, delete facts first in a request of their own, or ask for a higher limit. Reads, exports and deletes still work.",
} as const;

const TooLargeResponseSchema = z
  .object({
    error: z.object({
      code: z.enum(["PAYLOAD_TOO_LARGE"]),
      reason: z.enum(["STORAGE_LIMIT_EXCEEDED"]).optional().openapi({
        description:
          "Set when the world or the account has no room for the write, rather than the request itself being too large.",
      }),
      message: z.string(),
      retryable: ErrorRetryableSchema,
    }),
  })
  .openapi("TooLargeResponse");

/** The 413 that write routes document. */
export const storageLimitResponses = {
  413: {
    description:
      "The request is too large, or the write would pass a storage limit (reason STORAGE_LIMIT_EXCEEDED). Nothing was stored. Over a storage limit, reads, exports and deletes still work: delete facts first in a request of their own, or ask for a higher limit.",
    content: { "application/json": { schema: TooLargeResponseSchema } },
  },
};

/** Answers a write that a storage limit stopped. */
export function storageLimitResponse(c: Context) {
  return respondError(c, storageLimitError);
}
