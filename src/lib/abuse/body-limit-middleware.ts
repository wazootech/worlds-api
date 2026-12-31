import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Env } from "@/env";
import { respondError } from "@/lib/error-response";
import { maxImportBytes } from "./limits";

/**
 * bodyLimitMiddleware refuses a body that is larger than an import may be,
 * before anything reads it. Routes validate a body before they check the key.
 */
export const bodyLimitMiddleware: MiddlewareHandler<{ Bindings: Env }> = (
  c,
  next,
) => {
  const maxSize = maxImportBytes(c.env as unknown as Env);
  return bodyLimit({
    maxSize,
    onError: () =>
      respondError(c, {
        code: "PAYLOAD_TOO_LARGE",
        message: `Request body exceeds the ${maxSize} byte limit`,
      }),
  })(c, next);
};
