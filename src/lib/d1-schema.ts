import type { D1Database } from "@cloudflare/workers-types";
import { CONNECTION_DDL } from "./connections/schema";

/**
 * Control-plane D1 schema for worlds-api.
 *
 * RDF quads, search chunks, FTS tables, and their indexes are data-plane
 * objects owned and initialized by @wazootech/worlds-cloudflare.
 */
export const CONTROL_PLANE_DDL = [
  `CREATE TABLE IF NOT EXISTS worlds (
    world_id TEXT NOT NULL PRIMARY KEY,
    namespace TEXT NOT NULL,
    display_name TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'active',
    embedding_model TEXT NOT NULL DEFAULT 'tfjs-universal-sentence-encoder',
    chunk_size INTEGER NOT NULL DEFAULT 400,
    top_k INTEGER NOT NULL DEFAULT 10,
    min_score REAL NOT NULL DEFAULT 0.0,
    delete_time TEXT,
    expire_time TEXT,
    purge_status TEXT NOT NULL DEFAULT 'none',
    purged_at TEXT,
    create_time TEXT NOT NULL DEFAULT (datetime('now')),
    update_time TEXT NOT NULL DEFAULT (datetime('now')),
    -- The connected database that holds the facts; NULL means this one. Set when
    -- the world is created and never changed: a world does not move.
    database_id TEXT,
    -- The storage_id that its connection had then.
    storage_id TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_worlds_namespace ON worlds(namespace, state)`,
  `CREATE INDEX IF NOT EXISTS idx_worlds_purge ON worlds(state, purge_status, expire_time)`,
  `CREATE TABLE IF NOT EXISTS api_keys (
    uid TEXT PRIMARY KEY,
    key_hash TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    namespace TEXT NOT NULL,
    world_id TEXT,
    scopes TEXT NOT NULL DEFAULT '["data:read","data:write"]',
    create_time TEXT NOT NULL DEFAULT (datetime('now')),
    revoked_at TEXT,
    expires_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash) WHERE revoked_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_api_keys_namespace ON api_keys(namespace) WHERE revoked_at IS NULL`,
  // BYOK embeddings (worlds-api#1). New tables only, so the existing
  // CREATE TABLE IF NOT EXISTS mechanism applies them with no reset or ALTER.
  // One credential per (namespace, provider). ciphertext/iv are NULL once
  // revoked. kek_version selects which EMBEDDING_KEK_V<n> secret opens it.
  `CREATE TABLE IF NOT EXISTS embedding_credentials (
    credential_id TEXT NOT NULL PRIMARY KEY,
    namespace TEXT NOT NULL,
    provider TEXT NOT NULL,
    ciphertext TEXT,
    iv TEXT,
    kek_version INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    last4 TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    consecutive_auth_failures INTEGER NOT NULL DEFAULT 0,
    create_time TEXT NOT NULL,
    rotate_time TEXT,
    revoke_time TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_embedding_credentials_ns_provider ON embedding_credentials(namespace, provider)`,
  // Per-world index state: which model the world's vectors were built with and
  // whether they are usable. A missing row means "never indexed" (stale).
  // reindex_cursor is the last subject a windowed reindex finished; NULL when
  // no multi-call reindex pass is in progress.
  `CREATE TABLE IF NOT EXISTS world_embedding_state (
    world_id TEXT NOT NULL PRIMARY KEY,
    state TEXT NOT NULL,
    model TEXT NOT NULL,
    update_time TEXT NOT NULL,
    reindex_cursor TEXT,
    stale_reason TEXT
  )`,
  // Daily per-namespace spend counters (texts embedded), reserved atomically
  // before the provider is called.
  `CREATE TABLE IF NOT EXISTS embedding_usage (
    namespace TEXT NOT NULL,
    day TEXT NOT NULL,
    units INTEGER NOT NULL DEFAULT 0,
    index_units INTEGER NOT NULL DEFAULT 0,
    query_units INTEGER NOT NULL DEFAULT 0,
    update_time TEXT NOT NULL,
    PRIMARY KEY (namespace, day)
  )`,
  // Per-world OWL 2 RL inference setting. A new table (not a worlds column)
  // so the existing CREATE TABLE IF NOT EXISTS mechanism applies it with no
  // ALTER. A missing row means inference is off. This is the control-plane
  // flag only; the data plane additionally needs quads.derived (see
  // worlds-cloudflare repository: migrations/0001-quads-derived-column.sql).
  `CREATE TABLE IF NOT EXISTS world_inference (
    world_id TEXT NOT NULL PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    graphs TEXT,
    max_asserted_quads INTEGER,
    update_time TEXT NOT NULL
  )`,
  // Per-world provenance setting. A missing row means provenance is off. The
  // records themselves are a data-plane table that @wazootech/worlds-cloudflare creates.
  `CREATE TABLE IF NOT EXISTS world_provenance (
    world_id TEXT NOT NULL PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    update_time TEXT NOT NULL
  )`,
  // Per-world SHACL setting. A missing row means writes are checked. The shapes
  // themselves are quads in the world.
  `CREATE TABLE IF NOT EXISTS world_shacl (
    world_id TEXT NOT NULL PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    update_time TEXT NOT NULL
  )`,
  // Daily per-namespace D1 rows written by the data plane (index writes
  // included), for the opt-in NAMESPACE_DAILY_ROW_WRITE_BUDGET guard.
  `CREATE TABLE IF NOT EXISTS namespace_write_usage (
    namespace TEXT NOT NULL,
    day TEXT NOT NULL,
    rows_written INTEGER NOT NULL DEFAULT 0,
    update_time TEXT NOT NULL,
    PRIMARY KEY (namespace, day)
  )`,
  // Per-namespace override of the daily row budget, set by the platform from
  // the customer's plan. Absent means the NAMESPACE_DAILY_ROW_WRITE_BUDGET default.
  `CREATE TABLE IF NOT EXISTS namespace_write_budget (
    namespace TEXT PRIMARY KEY,
    daily_rows INTEGER NOT NULL,
    update_time TEXT NOT NULL
  )`,
  // What each world stores, in estimated bytes. Every write adds to it, and
  // `exact` is 1 while the number is a count of the stored rows. A world
  // without a row is counted at its next write.
  `CREATE TABLE IF NOT EXISTS world_storage (
    world_id TEXT NOT NULL PRIMARY KEY,
    namespace TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    exact INTEGER NOT NULL DEFAULT 0,
    count_time TEXT NOT NULL DEFAULT ''
  )`,
  // Per-namespace bytes that each world may store, for a plan with more than
  // the deployment's default. Absent means the default.
  `CREATE TABLE IF NOT EXISTS namespace_storage_limit (
    namespace TEXT NOT NULL PRIMARY KEY,
    world_bytes INTEGER NOT NULL,
    update_time TEXT NOT NULL
  )`,
  // Per-namespace bytes that all of its worlds may store together. Absent or NULL
  // means ten times the limit of one world; NULL was chosen by the platform.
  `CREATE TABLE IF NOT EXISTS namespace_total_storage (
    namespace TEXT NOT NULL PRIMARY KEY,
    total_bytes INTEGER,
    update_time TEXT NOT NULL
  )`,
  // Daily per-world usage counters (worlds-api#17), by UTC day. The namespace
  // comes from `worlds`. Not in REQUIRED_COLUMNS: /ready must not depend on
  // counters.
  `CREATE TABLE IF NOT EXISTS world_usage (
    world_id TEXT NOT NULL,
    day TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    sparql_runs INTEGER NOT NULL DEFAULT 0,
    quads_imported INTEGER NOT NULL DEFAULT 0,
    quads_exported INTEGER NOT NULL DEFAULT 0,
    update_time TEXT NOT NULL,
    PRIMARY KEY (world_id, day)
  )`,
  // Databases in the Cloudflare accounts of users (worlds-api#333). `state` is
  // 'pending' until the first setup is done, then 'connected', 'disconnected' or
  // 'lost'. New worlds of a namespace go to its connected one, and are refused
  // while that is lost. How to reach a database is not stored here.
  `CREATE TABLE IF NOT EXISTS connected_databases (
    database_id TEXT NOT NULL PRIMARY KEY,
    namespace TEXT NOT NULL,
    state TEXT NOT NULL,
    create_time TEXT NOT NULL,
    update_time TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_connected_databases_namespace ON connected_databases(namespace) WHERE state IN ('connected', 'lost')`,
  ...CONNECTION_DDL,
] as const;

const REQUIRED_COLUMNS = {
  worlds: [
    "world_id",
    "namespace",
    "display_name",
    "state",
    "embedding_model",
    "chunk_size",
    "top_k",
    "min_score",
    "delete_time",
    "expire_time",
    "purge_status",
    "purged_at",
    "create_time",
    "update_time",
    "database_id",
    "storage_id",
  ],
  api_keys: [
    "uid",
    "key_hash",
    "name",
    "namespace",
    "world_id",
    "scopes",
    "create_time",
    "revoked_at",
    "expires_at",
  ],
  embedding_credentials: [
    "credential_id",
    "namespace",
    "provider",
    "ciphertext",
    "iv",
    "kek_version",
    "fingerprint",
    "last4",
    "status",
    "consecutive_auth_failures",
    "create_time",
    "rotate_time",
    "revoke_time",
  ],
  world_embedding_state: [
    "world_id",
    "state",
    "model",
    "update_time",
    "reindex_cursor",
    "stale_reason",
  ],
  world_inference: [
    "world_id",
    "enabled",
    "graphs",
    "max_asserted_quads",
    "update_time",
  ],
  world_provenance: ["world_id", "enabled", "update_time"],
  world_shacl: ["world_id", "enabled", "update_time"],
  connected_databases: [
    "database_id",
    "namespace",
    "state",
    "create_time",
    "update_time",
  ],
  connections: [
    "connection_id",
    "namespace",
    "cloudflare_account_id",
    "name",
    "storage_id",
    "storage_used",
    "version",
    "vectors",
    "activate_time",
  ],
  connection_keys: [
    "connection_id",
    "key_id",
    "state",
    "worker_name",
    "address",
    "public_key",
    "ciphertext",
    "iv",
    "kek_version",
    "create_time",
  ],
  given_up_worlds: ["world_id", "connection_id"],
  deleted_namespaces: ["namespace"],
} as const;

const REQUIRED_PRIMARY_KEYS = {
  worlds: "world_id",
  api_keys: "uid",
  embedding_credentials: "credential_id",
  world_embedding_state: "world_id",
  world_inference: "world_id",
  world_provenance: "world_id",
  world_shacl: "world_id",
  connected_databases: "database_id",
  connections: "connection_id",
  connection_keys: "connection_id, key_id",
  given_up_worlds: "world_id",
  deleted_namespaces: "namespace",
} as const;

const FORBIDDEN_COLUMNS = {
  worlds: ["uid", "worlds_api_uid", "slug"],
  api_keys: ["world_uid"],
  embedding_credentials: [],
  world_embedding_state: [],
  world_inference: [],
  world_provenance: [],
  world_shacl: [],
  connected_databases: [],
  connections: [],
  connection_keys: [],
  given_up_worlds: [],
  deleted_namespaces: [],
} as const;

async function ensureApiKeyExpiry(db: D1Database): Promise<void> {
  const columns = db.prepare("PRAGMA table_info('api_keys')");
  const hasExpiry = async () =>
    (await columns.all<{ name: string }>()).results.some(
      (column) => column.name === "expires_at",
    );
  const revokeUnbounded = db.prepare(
    "UPDATE api_keys SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE revoked_at IS NULL AND expires_at IS NULL",
  );
  if (!(await hasExpiry())) {
    try {
      await db.batch([
        db.prepare("ALTER TABLE api_keys ADD COLUMN expires_at TEXT"),
        revokeUnbounded,
      ]);
      return;
    } catch (error) {
      // A concurrent initializer may have completed the migration first.
      if (!(await hasExpiry())) throw error;
    }
  }
  await revokeUnbounded.run();
}

/** Adds a nullable column to a table that was created without it. */
async function ensureColumn(db: D1Database, table: string, column: string) {
  const hasColumn = async () =>
    (
      await db.prepare(`PRAGMA table_info('${table}')`).all<{ name: string }>()
    ).results.some(({ name }) => name === column);
  if (await hasColumn()) return;
  try {
    await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`).run();
  } catch (error) {
    // Another isolate may have added the column since our schema check.
    if (!(await hasColumn())) throw error;
  }
}

/** Initializes the control-plane schema and fails visibly if D1 rejects DDL. */
export async function ensureControlPlaneSchema(db: D1Database): Promise<void> {
  try {
    // One call: every new isolate makes it before its first request.
    await db.batch(CONTROL_PLANE_DDL.map((ddl) => db.prepare(ddl)));
  } catch (error) {
    console.error("Worlds API control-plane DDL failed", { error });
    throw error;
  }
  await ensureApiKeyExpiry(db);
  await ensureColumn(db, "world_embedding_state", "stale_reason");
  await ensureColumn(db, "worlds", "database_id");
  await ensureColumn(db, "worlds", "storage_id");
}

/** Checks the control-plane columns and primary keys used by this API. */
export async function assertControlPlaneSchema(db: D1Database): Promise<void> {
  for (const table of Object.keys(REQUIRED_COLUMNS) as Array<
    keyof typeof REQUIRED_COLUMNS
  >) {
    const result = await db
      .prepare(`PRAGMA table_info('${table}')`)
      .all<{ name: string; pk: number; notnull: number }>();
    const rows = result.results ?? [];
    const names = new Set(rows.map((row) => row.name));
    const missing = REQUIRED_COLUMNS[table].filter(
      (column) => !names.has(column),
    );
    const primaryKeys = rows.filter((row) => Number(row.pk) > 0);
    const details: string[] = [];
    const forbidden = FORBIDDEN_COLUMNS[table].filter((column) =>
      names.has(column),
    );

    if (rows.length === 0) details.push("table is missing");
    if (missing.length > 0)
      details.push(`missing columns: ${missing.join(", ")}`);
    if (forbidden.length > 0)
      details.push(`legacy columns present: ${forbidden.join(", ")}`);

    const primaryKey = REQUIRED_PRIMARY_KEYS[table];
    const found = primaryKeys.map((row) => row.name).join(", ") || "none";
    if (found !== primaryKey) {
      details.push(`expected primary key ${primaryKey}, found ${found}`);
    }
    if (
      table === "worlds" &&
      Number(rows.find((row) => row.name === "world_id")?.notnull) !== 1
    ) {
      details.push("world_id must be NOT NULL");
    }

    if (details.length > 0) {
      throw new Error(
        `Control-plane schema mismatch for ${table}: ${details.join("; ")}`,
      );
    }
  }
}

/** @deprecated Data-plane tables are owned by @wazootech/worlds-cloudflare. */
export const PER_WORLD_DDL: string[] = [];

/** @deprecated Data-plane schema initialization is performed by the SDK factory. */
export async function ensurePerWorldSchema(_db: D1Database): Promise<void> {}
