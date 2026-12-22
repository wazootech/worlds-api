import type { Context } from "hono";
import { ERROR_CATALOG, type ErrorCode } from "./error-catalog";
import { respond } from "./respond";

export interface ApiError {
  code: ErrorCode;
  message: string;
}

function errorBody<T extends ApiError>(
  error: T,
  retryable = ERROR_CATALOG[error.code].retryable,
) {
  return { error: { ...error, retryable } };
}

export function respondError<T extends ApiError>(
  c: Context,
  error: T,
  retryable?: boolean,
) {
  return respond(
    c,
    errorBody(error, retryable),
    ERROR_CATALOG[error.code].status,
  );
}

export function errorResponse(error: ApiError): Response {
  return Response.json(errorBody(error), {
    status: ERROR_CATALOG[error.code].status,
  });
}

// The probes keep their top-level string. Anyone can read them, so it says
// nothing about the cause, which is logged instead.
export const probeError = {
  error: "The service is unavailable",
  code: "SERVICE_UNAVAILABLE",
  retryable: ERROR_CATALOG.SERVICE_UNAVAILABLE.retryable,
} as const;
