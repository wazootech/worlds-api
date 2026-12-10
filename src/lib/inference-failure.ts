import type { Context } from "hono";
import { respond } from "./respond";

type InferenceSizeGuard = Error & { name: "InferenceSizeGuardError" };

/**
 * Whether reasoning over a world reached a limit, so that a write or a back-fill
 * was refused. Goes by name, like the other errors of the data plane. The message
 * says which limit, and repeats nothing that is stored.
 */
export function isInferenceSizeGuard(
  error: unknown,
): error is InferenceSizeGuard {
  return error instanceof Error && error.name === "InferenceSizeGuardError";
}

/** Answers a request that inference refused. Nothing was written. */
export function inferenceFailureResponse(c: Context, error: Error) {
  return respond(
    c,
    { error: { code: "INFERENCE_SIZE_GUARD", message: error.message } },
    422,
  );
}
