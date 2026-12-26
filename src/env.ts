export type Env = {
  /** D1 database binding (single database for control plane + per-world data). */
  DB: import("@cloudflare/workers-types").D1Database;
  /**
   * Vectorize binding for the outside-D1 vector index (Phase C, worlds-api#1).
   * When set, worlds-api threads it into the search SDK; hybrid/semantic search
   * activates only once an embedding source is also configured
   * (BYOK per-world keys; a world needs an active credential and a ready
   * embedding state). Without it, search stays keyword-only (graceful per
   * engine design).
   */
  VECTORIZE_INDEX?: import("@cloudflare/workers-types").VectorizeIndex;
  /**
   * Key-encryption keys for customer embedding credentials: base64 of 32
   * random bytes, delivered as Worker secrets by the Infisical sync (see
   * `secret-registry.md`). Writes use the highest configured version; reads
   * use the version stored on the record. Absent or malformed means the
   * credential store fails closed (keyword-only search, credential routes 503).
   */
  EMBEDDING_KEK_V1?: string;
  EMBEDDING_KEK_V2?: string;
  /**
   * Write pool: max texts embedded per namespace per UTC day by import and
   * reindex (default 20000). Enforced in D1 before the provider is called.
   */
  EMBEDDING_DAILY_BUDGET?: string;
  /**
   * Max D1 rows one namespace's data plane may write per UTC day, index
   * entries included. Opt-in: unset disables it. Soft limit: a write is
   * refused with 429 WRITE_BUDGET_EXCEEDED once the budget is already used.
   * Protects the shared database (and the account's D1 quota) from one tenant.
   */
  NAMESPACE_DAILY_ROW_WRITE_BUDGET?: string;
  /**
   * Max bytes one world may store (default 30000000), unless the platform set
   * another limit for its namespace. Anything but a positive number keeps the
   * default. See src/lib/world-storage/limits.ts.
   */
  WORLD_STORAGE_LIMIT_BYTES?: string;
  /**
   * Query pool: max search-time query embeds per namespace per UTC day
   * (default 5000). Separate from the write pool so search traffic cannot
   * starve import and reindex; exhaustion degrades search to keyword.
   */
  EMBEDDING_DAILY_QUERY_BUDGET?: string;
  /**
   * Max texts one reindex call may embed (default 5000). Larger worlds are
   * reindexed in windows across several calls (each resumes where the last
   * finished) instead of failing.
   */
  EMBEDDING_REINDEX_MAX_CHUNKS?: string;
  /**
   * Platform→data-plane admin key. The name is canonical platform-wide: the
   * value lives in Infisical as `WORLDS_API_ADMIN_KEY` for `prod`, is
   * chosen by each developer for local runs, and is delivered to the deployed
   * Worker by the Cloudflare
   * Workers Secret Sync. `src/lib/auth.ts` accepts it as `{ admin: true }`,
   * bypassing `api_keys`.
   */
  WORLDS_API_ADMIN_KEY?: string;
  /** Deploy environment: "prod", "preview" (PR previews), or unset locally. */
  WAZOO_ENV?: string;
  // Abuse-prevention knobs (all optional, defaults applied in code).
  SPARQL_TIMEOUT_MS?: string;
  SPARQL_MAX_QUERY_LENGTH?: string;
  SPARQL_MAX_RESULTS?: string;
  /**
   * Most rows one SPARQL request may build while it runs (default 100000).
   * Long text and much work per row reach it with fewer rows.
   * Anything but a positive number keeps the default: it can't be turned off.
   * Worlds in connected accounts may build at most 30000.
   */
  SPARQL_MAX_ROWS?: string;
  /**
   * Most bytes the body of one SPARQL result may take (default 5 MiB). Keeps
   * the default on anything but a positive number, like SPARQL_MAX_ROWS.
   */
  SPARQL_MAX_RESPONSE_BYTES?: string;
  /**
   * Most SPARQL requests one isolate runs at once (default 1); the next gets
   * 503 SERVER_BUSY. Keeps the default on anything but a positive number.
   * Worlds in connected accounts have their own limit, in sparql/concurrency.ts.
   */
  SPARQL_MAX_CONCURRENT?: string;
  MAX_IMPORT_BYTES?: string;
  MAX_IMPORT_QUADS?: string;
  RATE_LIMIT_RPM?: string;
  RATE_LIMIT_BURST?: string;
  CORS_ORIGINS?: string;
};

export function fromBindings(env: Record<string, unknown>): Env {
  return {
    DB: env.DB as import("@cloudflare/workers-types").D1Database,
    VECTORIZE_INDEX: env.VECTORIZE_INDEX as
      import("@cloudflare/workers-types").VectorizeIndex | undefined,
    EMBEDDING_KEK_V1: env.EMBEDDING_KEK_V1
      ? String(env.EMBEDDING_KEK_V1)
      : undefined,
    EMBEDDING_KEK_V2: env.EMBEDDING_KEK_V2
      ? String(env.EMBEDDING_KEK_V2)
      : undefined,
    EMBEDDING_DAILY_BUDGET: env.EMBEDDING_DAILY_BUDGET
      ? String(env.EMBEDDING_DAILY_BUDGET)
      : undefined,
    EMBEDDING_DAILY_QUERY_BUDGET: env.EMBEDDING_DAILY_QUERY_BUDGET
      ? String(env.EMBEDDING_DAILY_QUERY_BUDGET)
      : undefined,
    EMBEDDING_REINDEX_MAX_CHUNKS: env.EMBEDDING_REINDEX_MAX_CHUNKS
      ? String(env.EMBEDDING_REINDEX_MAX_CHUNKS)
      : undefined,
    WORLDS_API_ADMIN_KEY: env.WORLDS_API_ADMIN_KEY
      ? String(env.WORLDS_API_ADMIN_KEY)
      : undefined,
    WAZOO_ENV: env.WAZOO_ENV ? String(env.WAZOO_ENV) : undefined,
    SPARQL_TIMEOUT_MS: env.SPARQL_TIMEOUT_MS
      ? String(env.SPARQL_TIMEOUT_MS)
      : undefined,
    SPARQL_MAX_QUERY_LENGTH: env.SPARQL_MAX_QUERY_LENGTH
      ? String(env.SPARQL_MAX_QUERY_LENGTH)
      : undefined,
    SPARQL_MAX_RESULTS: env.SPARQL_MAX_RESULTS
      ? String(env.SPARQL_MAX_RESULTS)
      : undefined,
    SPARQL_MAX_ROWS: env.SPARQL_MAX_ROWS
      ? String(env.SPARQL_MAX_ROWS)
      : undefined,
    SPARQL_MAX_RESPONSE_BYTES: env.SPARQL_MAX_RESPONSE_BYTES
      ? String(env.SPARQL_MAX_RESPONSE_BYTES)
      : undefined,
    SPARQL_MAX_CONCURRENT: env.SPARQL_MAX_CONCURRENT
      ? String(env.SPARQL_MAX_CONCURRENT)
      : undefined,
    MAX_IMPORT_BYTES: env.MAX_IMPORT_BYTES
      ? String(env.MAX_IMPORT_BYTES)
      : undefined,
    MAX_IMPORT_QUADS: env.MAX_IMPORT_QUADS
      ? String(env.MAX_IMPORT_QUADS)
      : undefined,
    RATE_LIMIT_RPM: env.RATE_LIMIT_RPM ? String(env.RATE_LIMIT_RPM) : undefined,
    RATE_LIMIT_BURST: env.RATE_LIMIT_BURST
      ? String(env.RATE_LIMIT_BURST)
      : undefined,
    CORS_ORIGINS: env.CORS_ORIGINS ? String(env.CORS_ORIGINS) : undefined,
  };
}
