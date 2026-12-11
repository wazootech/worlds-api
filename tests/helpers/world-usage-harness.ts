import { afterEach, beforeEach, vi } from "vitest";
import app from "@/app";
import { sha256Hex } from "@/lib/crypto";
import { ensureControlPlaneSchema } from "@/lib/d1-schema";
import { resetPendingWriteUsage } from "@/lib/write-budget";
import { clearSdkCache } from "@/lib/world-db";
import { createSqliteD1, type SqliteD1 } from "./sqlite-d1";

export const WORLD = "w_00000000000000000000000001";
export const FOREIGN = "w_00000000000000000000000002";
/** A well-formed ID that no world has. */
export const MISSING = "w_00000000000000000000000009";
export const NOON = new Date("2026-12-04T12:00:00.000Z");

/** The database of the running test. */
export let db: SqliteD1;

/** A world, its namespace `ns`, another namespace, and a key for each case. */
async function seed() {
  db = createSqliteD1();
  await ensureControlPlaneSchema(db as any);
  addWorld(WORLD, "ns");
  addWorld(FOREIGN, "other");
  await addKey("ns-key", "ns");
  await addKey("world-key", "ns", { worldId: WORLD });
  await addKey("sibling-key", "ns", { worldId: "w_sibling" });
  await addKey("other-key", "other");
  await addKey("read-key", "ns", { scopes: ["data:read"] });
  await addKey("write-key", "ns", { scopes: ["data:write"] });
}

export function addWorld(worldId: string, namespace: string, state = "active") {
  db.raw
    .prepare(
      "INSERT INTO worlds (world_id, namespace, display_name, state) VALUES (?, ?, '', ?)",
    )
    .run(worldId, namespace, state);
}

export async function addKey(
  token: string,
  namespace: string,
  options: { worldId?: string; scopes?: string[] } = {},
) {
  db.raw
    .prepare(
      "INSERT INTO api_keys (uid, key_hash, namespace, world_id, scopes, expires_at) VALUES (?, ?, ?, ?, ?, '2099-01-01T00:00:00.000Z')",
    )
    .run(
      token,
      await sha256Hex(token),
      namespace,
      options.worldId ?? null,
      JSON.stringify(options.scopes ?? ["data:read", "data:write"]),
    );
}

/** Fresh data and a fake clock at noon UTC, with real promises and I/O. */
export function useUsageDb() {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"], now: NOON });
    resetPendingWriteUsage();
    clearSdkCache(); // a cached SDK holds the previous test's database
    await seed();
  });
  afterEach(async () => {
    // Let a pending flush run, so that no count reaches the next test.
    await vi.advanceTimersByTimeAsync(30_000);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
}

export const envOf = (overrides: Record<string, unknown> = {}) =>
  ({
    DB: db,
    WORLDS_API_ADMIN_KEY: "admin-token",
    RATE_LIMIT_RPM: "0",
    ...overrides,
  }) as any;

/** An execution context like the one Workers passes. */
export function executionCtx() {
  const waiting: Array<Promise<unknown>> = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => void waiting.push(promise),
    passThroughOnException: () => {},
  } as any;
  return { ctx, waiting };
}

/** Sends a request: POST with a body, GET without one. */
export function call(
  path: string,
  token: string | null,
  body?: unknown,
  env = envOf(),
  ctx = executionCtx().ctx,
  target = app,
) {
  return target.request(
    path,
    {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        ...(token !== null && { authorization: `Bearer ${token}` }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    },
    env,
    ctx,
  );
}

/** Lets the scheduled flush run. */
export const flush = () => vi.advanceTimersByTimeAsync(10_000);

/** The stored counts, as `[day, requests, runs, imported, exported]` rows. */
export function storedUsage(worldId = WORLD) {
  return db.raw
    .prepare(
      "SELECT day, requests, sparql_runs, quads_imported, quads_exported FROM world_usage WHERE world_id = ? ORDER BY day",
    )
    .all(worldId)
    .map((row) => Object.values(row as object));
}
