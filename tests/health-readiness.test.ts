import { afterEach, describe, expect, it, vi } from "vitest";

const schema = {
  worlds: [
    { name: "world_id", pk: 1, notnull: 1 },
    { name: "namespace", pk: 0 },
    { name: "display_name", pk: 0 },
    { name: "state", pk: 0 },
    { name: "embedding_model", pk: 0 },
    { name: "chunk_size", pk: 0 },
    { name: "top_k", pk: 0 },
    { name: "min_score", pk: 0 },
    { name: "delete_time", pk: 0 },
    { name: "expire_time", pk: 0 },
    { name: "purge_status", pk: 0 },
    { name: "purged_at", pk: 0 },
    { name: "create_time", pk: 0 },
    { name: "update_time", pk: 0 },
    { name: "database_id", pk: 0 },
    { name: "storage_id", pk: 0 },
  ],
  api_keys: [
    { name: "uid", pk: 1 },
    { name: "key_hash", pk: 0 },
    { name: "name", pk: 0 },
    { name: "namespace", pk: 0 },
    { name: "world_id", pk: 0 },
    { name: "scopes", pk: 0 },
    { name: "create_time", pk: 0 },
    { name: "revoked_at", pk: 0 },
    { name: "expires_at", pk: 0 },
  ],
  embedding_credentials: [
    { name: "credential_id", pk: 1 },
    { name: "namespace", pk: 0 },
    { name: "provider", pk: 0 },
    { name: "ciphertext", pk: 0 },
    { name: "iv", pk: 0 },
    { name: "kek_version", pk: 0 },
    { name: "fingerprint", pk: 0 },
    { name: "last4", pk: 0 },
    { name: "status", pk: 0 },
    { name: "consecutive_auth_failures", pk: 0 },
    { name: "create_time", pk: 0 },
    { name: "rotate_time", pk: 0 },
    { name: "revoke_time", pk: 0 },
  ],
  world_embedding_state: [
    { name: "world_id", pk: 1 },
    { name: "state", pk: 0 },
    { name: "model", pk: 0 },
    { name: "update_time", pk: 0 },
    { name: "reindex_cursor", pk: 0 },
    { name: "stale_reason", pk: 0 },
  ],
  world_inference: [
    { name: "world_id", pk: 1 },
    { name: "enabled", pk: 0 },
    { name: "graphs", pk: 0 },
    { name: "max_asserted_quads", pk: 0 },
    { name: "update_time", pk: 0 },
  ],
  world_provenance: [
    { name: "world_id", pk: 1 },
    { name: "enabled", pk: 0 },
    { name: "update_time", pk: 0 },
  ],
  world_shacl: [
    { name: "world_id", pk: 1 },
    { name: "enabled", pk: 0 },
    { name: "update_time", pk: 0 },
  ],
  connected_databases: [
    { name: "database_id", pk: 1 },
    { name: "namespace", pk: 0 },
    { name: "state", pk: 0 },
    { name: "create_time", pk: 0 },
    { name: "update_time", pk: 0 },
  ],
  connections: [
    { name: "connection_id", pk: 1 },
    { name: "namespace", pk: 0 },
    { name: "cloudflare_account_id", pk: 0 },
    { name: "name", pk: 0 },
    { name: "storage_id", pk: 0 },
    { name: "storage_used", pk: 0 },
    { name: "version", pk: 0 },
    { name: "vectors", pk: 0 },
    { name: "activate_time", pk: 0 },
  ],
  connection_keys: [
    { name: "connection_id", pk: 1 },
    { name: "key_id", pk: 2 },
    { name: "state", pk: 0 },
    { name: "worker_name", pk: 0 },
    { name: "address", pk: 0 },
    { name: "public_key", pk: 0 },
    { name: "ciphertext", pk: 0 },
    { name: "iv", pk: 0 },
    { name: "kek_version", pk: 0 },
    { name: "create_time", pk: 0 },
  ],
  given_up_worlds: [
    { name: "world_id", pk: 1 },
    { name: "connection_id", pk: 0 },
  ],
  deleted_namespaces: [{ name: "namespace", pk: 1 }],
};

function makeDb(
  schemas: Record<
    string,
    Array<{ name: string; pk: number; notnull?: number }>
  >,
  run: (sql: string) => Promise<unknown> = async () => ({ success: true }),
) {
  return {
    exec: vi.fn(async () => {}),
    prepare(sql: string) {
      return {
        all: async () => {
          const table = sql.match(/PRAGMA table_info\('([^']+)'\)/)?.[1];
          return { results: table ? (schemas[table] ?? []) : [] };
        },
        first: async () => ({ value: 1 }),
        run: () => run(sql),
      };
    },
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
      for (const statement of statements) await statement.run();
    },
  } as unknown as D1Database;
}

async function requestReady(db: D1Database) {
  vi.resetModules();
  const app = (await import("@/app")).default;
  const executionCtx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  return app.request("/ready", {}, { DB: db } as never, executionCtx);
}

async function requestHealth(db: D1Database) {
  vi.resetModules();
  const app = (await import("@/app")).default;
  const executionCtx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;
  return app.request("/health", {}, { DB: db } as never, executionCtx);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const gitSha = "0123456789abcdef0123456789abcdef01234567";

describe("GET /ready", () => {
  it("keeps liveness separate from schema readiness", async () => {
    vi.stubGlobal("BUILD_GIT_SHA", gitSha);
    const legacy = {
      ...schema,
      worlds: schema.worlds.map((column) =>
        column.name === "world_id" ? { name: "uid", pk: 1 } : column,
      ),
    };
    const res = await requestHealth(makeDb(legacy));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ status: "ok", gitSha });
  });

  it("reports the deployed Git SHA when liveness is degraded", async () => {
    vi.stubGlobal("BUILD_GIT_SHA", gitSha);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = makeDb(schema);
    vi.spyOn(db, "prepare").mockImplementation(() => {
      throw new Error("D1 unavailable");
    });
    const res = await requestHealth(db);

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({
      status: "degraded",
      code: "SERVICE_UNAVAILABLE",
      retryable: true,
      gitSha,
      error: "The service is unavailable",
    });
    expect(String(log.mock.lastCall)).toContain("D1 unavailable");
  });

  it("returns ready only when the control-plane schema matches", async () => {
    const res = await requestReady(makeDb(schema));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ status: "ready" });
  });

  it("rejects a nullable world_id primary key", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const nullable = {
      ...schema,
      worlds: schema.worlds.map((column) =>
        column.name === "world_id" ? { ...column, notnull: 0 } : column,
      ),
    };
    const res = await requestReady(makeDb(nullable));

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({
      status: "not_ready",
      code: "SERVICE_UNAVAILABLE",
      retryable: true,
      error: "The service is unavailable",
    });
    expect(String(log.mock.lastCall)).toContain("world_id must be NOT NULL");
  });

  it("rejects the legacy worlds.uid schema", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const legacy = {
      ...schema,
      worlds: schema.worlds.map((column) =>
        column.name === "world_id" ? { name: "uid", pk: 1 } : column,
      ),
    };
    const res = await requestReady(makeDb(legacy));
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({
      status: "not_ready",
      code: "SERVICE_UNAVAILABLE",
      retryable: true,
      error: "The service is unavailable",
    });
    expect(String(log.mock.calls)).toContain("missing columns: world_id");
  });

  it("reports DDL failures as not ready", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = makeDb(schema, async () => {
      throw new Error("schema DDL rejected");
    });
    const res = await requestReady(db);
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({
      status: "not_ready",
      code: "SERVICE_UNAVAILABLE",
      retryable: true,
      error: "The service is unavailable",
    });
    expect(log).toHaveBeenCalledOnce();
  });
});
