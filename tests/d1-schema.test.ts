import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertControlPlaneSchema,
  CONTROL_PLANE_DDL,
  ensureControlPlaneSchema,
} from "@/lib/d1-schema";

import { createSqliteD1 } from "./helpers/sqlite-d1";

const canonicalSchema = {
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
  > = {},
  run: (sql: string) => Promise<unknown> = async () => ({ success: true }),
) {
  return {
    prepare(sql: string) {
      return {
        all: async () => {
          const table = sql.match(/PRAGMA table_info\('([^']+)'\)/)?.[1];
          return { results: table ? (schemas[table] ?? []) : [] };
        },
        run: () => run(sql),
      };
    },
    batch: async (statements: Array<{ run: () => Promise<unknown> }>) => {
      for (const statement of statements) await statement.run();
    },
  } as unknown as D1Database;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Worlds API control-plane schema", () => {
  it("runs every DDL statement", async () => {
    const run = vi.fn(async (_sql: string) => ({ success: true }));
    await ensureControlPlaneSchema(makeDb(canonicalSchema, run));
    expect(run.mock.calls.map(([sql]) => sql)).toEqual([
      ...CONTROL_PLANE_DDL,
      expect.stringMatching(/^UPDATE api_keys .*expires_at IS NULL$/),
    ]);
  });

  it("adds the stale reason to an existing schema without changing existing rows", async () => {
    const db = createSqliteD1();
    db.raw.exec(`
      CREATE TABLE world_embedding_state (
        world_id TEXT NOT NULL PRIMARY KEY,
        state TEXT NOT NULL,
        model TEXT NOT NULL,
        update_time TEXT NOT NULL,
        reindex_cursor TEXT
      );
      INSERT INTO world_embedding_state VALUES ('w_legacy', 'stale', 'model', '', 'cursor');
    `);
    const binding = db as unknown as D1Database;
    await Promise.all([
      ensureControlPlaneSchema(binding),
      ensureControlPlaneSchema(binding),
    ]);
    await expect(assertControlPlaneSchema(binding)).resolves.toBeUndefined();
    expect(db.raw.prepare("SELECT * FROM world_embedding_state").all()).toEqual(
      [
        {
          world_id: "w_legacy",
          state: "stale",
          model: "model",
          update_time: "",
          reindex_cursor: "cursor",
          stale_reason: null,
        },
      ],
    );
  });

  it("logs and propagates DDL failures", async () => {
    const error = new Error("D1 rejected statement");
    const run = vi.fn(async () => {
      throw error;
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(ensureControlPlaneSchema(makeDb({}, run))).rejects.toBe(error);
    expect(run).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith("Worlds API control-plane DDL failed", {
      error,
    });
  });

  it("accepts the canonical world_id primary key and required columns", async () => {
    await expect(
      assertControlPlaneSchema(makeDb(canonicalSchema)),
    ).resolves.toBeUndefined();
  });

  it("rejects a nullable world_id primary key", async () => {
    const nullableWorldId = {
      ...canonicalSchema,
      worlds: canonicalSchema.worlds.map((column) =>
        column.name === "world_id" ? { ...column, notnull: 0 } : column,
      ),
    };

    await expect(
      assertControlPlaneSchema(makeDb(nullableWorldId)),
    ).rejects.toThrow(/world_id must be NOT NULL/);
  });

  it("rejects legacy world identity columns alongside world_id", async () => {
    const legacyIdentity = {
      ...canonicalSchema,
      worlds: [
        ...canonicalSchema.worlds,
        { name: "uid", pk: 0 },
        { name: "worlds_api_uid", pk: 0 },
        { name: "slug", pk: 0 },
      ],
    };

    await expect(
      assertControlPlaneSchema(makeDb(legacyIdentity)),
    ).rejects.toThrow(/legacy columns present: uid, worlds_api_uid, slug/);
  });

  it("requires the API-key primary key used by this schema", async () => {
    const missingUid = {
      ...canonicalSchema,
      api_keys: canonicalSchema.api_keys.filter(
        (column) => column.name !== "uid",
      ),
    };

    await expect(assertControlPlaneSchema(makeDb(missingUid))).rejects.toThrow(
      /missing columns: uid; expected primary key uid, found none/,
    );
  });

  it("rejects a legacy world_uid reference on API keys", async () => {
    const legacyReference = {
      ...canonicalSchema,
      api_keys: [...canonicalSchema.api_keys, { name: "world_uid", pk: 0 }],
    };

    await expect(
      assertControlPlaneSchema(makeDb(legacyReference)),
    ).rejects.toThrow(/legacy columns present: world_uid/);
  });

  it("rejects the old worlds.uid schema", async () => {
    const legacySchema = {
      ...canonicalSchema,
      worlds: canonicalSchema.worlds.map((column) =>
        column.name === "world_id" ? { name: "uid", pk: 1 } : column,
      ),
    };

    await expect(
      assertControlPlaneSchema(makeDb(legacySchema)),
    ).rejects.toThrow(
      /Control-plane schema mismatch for worlds: missing columns: world_id; legacy columns present: uid; expected primary key world_id, found uid/,
    );
  });
});
