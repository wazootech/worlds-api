import type { Context } from "hono";
import { respond } from "./respond";
import { ErrorResponseSchema } from "./schemas";

/**
 * Whether a write gave up because other writes kept changing the world. The engine
 * has tried several times by then.
 */
export function isConcurrentWriteError(error: unknown): boolean {
  return error instanceof Error && error.name === "ConcurrentWriteError";
}

/** The 409 that write routes document. */
export const concurrentWriteResponses = {
  409: {
    description:
      "Other writes kept changing the world while this one was checked against its SHACL shapes or used for inference (CONCURRENT_WRITES). Nothing was written and the same request can be retried.",
    content: { "application/json": { schema: ErrorResponseSchema } },
  },
};

/** Answers a write that gave up. Nothing was written. */
export function concurrentWriteResponse(c: Context) {
  return respond(
    c,
    {
      error: {
        code: "CONCURRENT_WRITES",
        message:
          "Other writes kept changing this world. Nothing was written. Try again.",
      },
    },
    409,
  );
}
