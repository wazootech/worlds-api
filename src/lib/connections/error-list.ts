import { LIMIT_MESSAGES } from "@/lib/connector/limits";

/**
 * CONNECTION_ERRORS are the errors of the setup. They aren't in ERROR_CATALOG,
 * because every other endpoint would then declare them, too.
 */
export const CONNECTION_ERRORS = [
  {
    code: "CONNECTIONS_NOT_CONFIGURED",
    status: 503,
    retryable: false,
    message:
      "This deployment has no secret to protect connection keys. Nothing was created.",
  },
  {
    code: "NAMESPACE_DELETED",
    status: 410,
    retryable: false,
    message: "This namespace was deleted.",
  },
  {
    code: "CONNECTION_NOT_FOUND",
    status: 404,
    retryable: false,
    message: "The namespace has no such connection.",
  },
  {
    code: "CONNECTION_EXISTS",
    status: 409,
    retryable: false,
    message:
      "Another Cloudflare account is connected or being connected. Remove that connection first.",
  },
  {
    code: "WORLDS_IN_OTHER_ACCOUNT",
    status: 409,
    retryable: false,
    message:
      "Worlds of this namespace are stored in another Cloudflare account. Reconnect that one, or delete those worlds.",
  },
  {
    code: "INVALID_ADDRESS",
    status: 400,
    retryable: false,
    message:
      "The address must be https://<worker>.<subdomain>.workers.dev, with a Worker name that this connection was given.",
  },
  {
    code: "CONNECTOR_REFUSED",
    status: 502,
    retryable: false,
    message: "The connector doesn't accept our key.",
  },
  {
    code: "CONNECTOR_UNSUPPORTED",
    status: 502,
    retryable: false,
    message: "The connector speaks another protocol version.",
  },
  {
    code: "CONNECTOR_UNREACHABLE",
    status: 502,
    retryable: true,
    message:
      "No connector answered at this address in time. Try again in a moment.",
  },
  {
    code: "DAILY_LIMIT",
    status: 502,
    retryable: false,
    message: LIMIT_MESSAGES.DAILY_LIMIT,
  },
  {
    code: "ROWS_READ_LIMIT",
    status: 502,
    retryable: false,
    message: LIMIT_MESSAGES.ROWS_READ_LIMIT,
  },
  {
    code: "ROWS_WRITTEN_LIMIT",
    status: 502,
    retryable: false,
    message: LIMIT_MESSAGES.ROWS_WRITTEN_LIMIT,
  },
  {
    code: "DATABASE_FULL",
    status: 502,
    retryable: false,
    message: LIMIT_MESSAGES.DATABASE_FULL,
  },
  {
    code: "STORAGE_FULL",
    status: 502,
    retryable: false,
    message: LIMIT_MESSAGES.STORAGE_FULL,
  },
  {
    code: "DATABASE_LOST",
    status: 409,
    retryable: false,
    message:
      "The connector has a new database, but this connection had one before.",
  },
  {
    code: "DATABASE_MISMATCH",
    status: 409,
    retryable: false,
    message:
      "The database belongs to another connection, or is an old copy of this one.",
  },
  {
    code: "DATABASE_NOT_LOST",
    status: 409,
    retryable: false,
    message: "The database of this connection isn't lost.",
  },
  {
    code: "LOST_WORLDS_CHANGED",
    status: 409,
    retryable: false,
    message:
      "The number of lost worlds is another one now. Show it, and ask again.",
  },
] as const;
