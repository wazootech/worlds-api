import type { ContentfulStatusCode } from "hono/utils/http-status";

type ErrorCatalog = Record<
  string,
  {
    status: ContentfulStatusCode;
    retryable: boolean;
  }
>;

export const ERROR_CATALOG = {
  CONCURRENT_WRITES: { status: 409, retryable: true },
  EMBEDDING_BUDGET_EXCEEDED: { status: 429, retryable: false },
  EMBEDDING_CREDENTIAL_REQUIRED: { status: 409, retryable: false },
  EMBEDDING_FAILED: { status: 502, retryable: false },
  EMBEDDINGS_NOT_CONFIGURED: { status: 503, retryable: false },
  FORBIDDEN: { status: 403, retryable: false },
  INFERENCE_NOT_ENABLED: { status: 409, retryable: false },
  INFERENCE_SIZE_GUARD: { status: 422, retryable: false },
  INFERENCE_UNAVAILABLE: { status: 409, retryable: false },
  INTERNAL: { status: 500, retryable: false },
  INVALID_ARGUMENT: { status: 400, retryable: false },
  INVALID_SHAPES: { status: 422, retryable: false },
  NOT_FOUND: { status: 404, retryable: false },
  PAYLOAD_TOO_LARGE: { status: 413, retryable: false },
  PROVENANCE_NOT_ENABLED: { status: 409, retryable: false },
  QUERY_TIMEOUT: { status: 504, retryable: false },
  QUERY_TOO_LARGE: { status: 400, retryable: false },
  RATE_LIMITED: { status: 429, retryable: true },
  SERVER_BUSY: { status: 503, retryable: true },
  SERVICE_UNAVAILABLE: { status: 503, retryable: true },
  SHACL_LIMIT_EXCEEDED: { status: 422, retryable: false },
  SHACL_VIOLATION: { status: 422, retryable: false },
  STORAGE_LIMIT_EXCEEDED: { status: 422, retryable: false },
  UNAUTHORIZED: { status: 401, retryable: false },
  UNSUPPORTED_CONTENT_TYPE: { status: 415, retryable: false },
  UNSUPPORTED_FORMAT: { status: 400, retryable: false },
  UNSUPPORTED_QUERY_KIND: { status: 400, retryable: false },
  WORLD_RESTORE_BLOCKED: { status: 409, retryable: false },
  WRITE_BUDGET_EXCEEDED: { status: 429, retryable: false },
} as const satisfies ErrorCatalog;

export type ErrorCode = keyof typeof ERROR_CATALOG;
export const ERROR_CODES = Object.keys(ERROR_CATALOG) as ErrorCode[];
