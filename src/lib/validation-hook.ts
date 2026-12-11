import { respondError } from "./error-response";
import type { Hook } from "@hono/zod-openapi";
import type { Env } from "../env";

/** One zod issue, reduced to the fields the error message needs. */
interface ValidationIssue {
  path: PropertyKey[];
  message: string;
}

/** One line per problem, each prefixed by its dotted path when it has one. */
export function describeIssues(issues: readonly ValidationIssue[]): string {
  return issues
    .map(({ path, message }) =>
      path.length ? `${path.map(String).join(".")}: ${message}` : message,
    )
    .join("\n");
}

/**
 * Answers a request that fails schema validation (body, query, path, header)
 * with the documented ErrorResponse instead of the library's
 * `{ success, error: ZodError }` body (worlds-api#239).
 */
export const validationHook: Hook<
  unknown,
  { Bindings: Env },
  string,
  unknown
> = (result, c) => {
  if (result.success) return;
  return respondError(c, {
    code: "INVALID_ARGUMENT",
    message: describeIssues(result.error.issues),
  });
};
