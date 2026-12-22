import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { respondError } from "@/lib/error-response";
import { ErrorRetryableSchema } from "@/lib/schemas";

/** StorageLimitError stops a write that would pass a storage limit. */
export class StorageLimitError extends Error {
  constructor() {
    super("The write would pass a storage limit.");
    this.name = "StorageLimitError";
  }
}

/** Whether a write failed at a storage limit. The engine may wrap the error. */
export function isStorageLimitError(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause.name === "StorageLimitError") return true;
  }
  return false;
}

/**
 * The body of a refused write. The code is one that published clients know: a
 * new one would break those that list them all. The reason tells it apart.
 */
export const storageLimitError = {
  code: "PAYLOAD_TOO_LARGE",
  reason: "STORAGE_LIMIT_EXCEEDED",
  message:
    "This write would pass the storage limit of the world, or of all worlds of the account together, where deleted worlds count until they are purged. Delete data or ask for a higher limit. Reads, exports and deletes still work. A large write can be stored in part.",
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
      "The request is too large, or the write would pass a storage limit (reason STORAGE_LIMIT_EXCEEDED): delete data or ask for a higher limit. Reads, exports and deletes still work. Of a write over the limit, a part can be stored when it is large.",
    content: { "application/json": { schema: TooLargeResponseSchema } },
  },
};

/** Answers a write that a storage limit stopped. */
export function storageLimitResponse(c: Context) {
  return respondError(c, storageLimitError);
}
