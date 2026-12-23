const STATUS = {
  INVALID_REQUEST: 400,
  UNAUTHORIZED: 401,
  REQUEST_EXPIRED: 401,
  NOT_FOUND: 404,
  ALREADY_APPLIED: 409,
  TRANSFER_INCOMPLETE: 409,
  PIECE_CONFLICT: 409,
  TOO_LARGE: 413,
  CHECKSUM_MISMATCH: 422,
  DATABASE_ERROR: 500,
  VECTOR_ERROR: 500,
  INTERNAL: 500,
  NO_VECTOR_INDEX: 501,
  UNKNOWN: 503,
} as const;

/** ConnectorError is a failure that the caller is told about by its code. */
export class ConnectorError extends Error {
  constructor(
    readonly code: keyof typeof STATUS,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/**
 * errorResponse answers every failure, so that none is left for Cloudflare to
 * log. An unexpected one gets no details: they could hold something private.
 */
export function errorResponse(error: unknown): Response {
  const { code, message, details } =
    error instanceof ConnectorError
      ? error
      : new ConnectorError("INTERNAL", "The connector failed");
  return Response.json(
    { error: { code, message, ...details } },
    { status: STATUS[code] },
  );
}

/** unknownResult answers when a write may or may not have happened. */
export function unknownResult(): ConnectorError {
  return new ConnectorError("UNKNOWN", "Ask again with the same request ID");
}

/** messageOf reads the text of an error from D1 or Vectorize. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
