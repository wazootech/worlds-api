import type { Context } from "hono";
import { ConnectorFailure } from "@/lib/connector/answer";
import { respond } from "@/lib/respond";
import { CONNECTION_ERRORS } from "./error-list";

/** ConnectionErrorCode is one of the codes in docs/connector-setup-api.md. */
export type ConnectionErrorCode = (typeof CONNECTION_ERRORS)[number]["code"];

/** ConnectionError is a setup request that can't be done. */
export class ConnectionError extends Error {
  readonly retryable: boolean;
  readonly status: (typeof CONNECTION_ERRORS)[number]["status"];

  constructor(
    readonly code: ConnectionErrorCode,
    options?: ErrorOptions,
  ) {
    const error = CONNECTION_ERRORS.find((known) => known.code === code)!;
    super(error.message, options);
    this.name = "ConnectionError";
    this.retryable = error.retryable;
    this.status = error.status;
  }
}

/** connectorProblem names what a failed request says about the connector. */
export function connectorProblem(error: unknown): ConnectionError {
  if (!(error instanceof ConnectorFailure)) throw error;
  const code =
    error.code === "UNAUTHORIZED" || error.code === "REQUEST_EXPIRED"
      ? "CONNECTOR_REFUSED"
      : error.code === "DAILY_LIMIT"
        ? "DAILY_LIMIT"
        : "CONNECTOR_UNREACHABLE";
  return new ConnectionError(code, { cause: error });
}

/** Runs a setup request, and answers with the error if it can't be done. */
export async function answerConnection(
  c: Context,
  run: () => Promise<Response>,
): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof ConnectionError)) throw error;
    const { code, message, retryable, status } = error;
    return respond(c, { error: { code, message, retryable } }, status);
  }
}
