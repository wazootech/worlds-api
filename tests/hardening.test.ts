import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/app";
import type { Env } from "@/env";
import { sameSecret, sha256Hex } from "@/lib/crypto";
import { isDatabaseError } from "@/lib/database-error";
import { ensureControlPlaneSchema } from "@/lib/d1-schema";
import { clearSdkCache } from "@/lib/world-db";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const ADMIN_KEY = "fixture-admin-key";
const WORLD = "w_00000000000000000000000001";
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let env: Env;

beforeEach(async () => {
  clearSdkCache();
  env = {
    DB: createSqliteD1() as unknown as Env["DB"],
    WORLDS_API_ADMIN_KEY: ADMIN_KEY,
    RATE_LIMIT_RPM: "0",
  };
  await ensureControlPlaneSchema(env.DB);
  await env.DB.prepare(
    "INSERT INTO worlds (world_id, namespace, display_name) VALUES (?, 'ns', 'w')",
  )
    .bind(WORLD)
    .run();
});
afterEach(() => vi.restoreAllMocks());

async function addKey(token: string, scopes: string) {
  await env.DB.prepare(
    "INSERT INTO api_keys (uid, key_hash, namespace, scopes, expires_at) VALUES (?, ?, 'ns', ?, '2999-01-01T00:00:00.000Z')",
  )
    .bind(token, await sha256Hex(token), scopes)
    .run();
}

const send = (token: string, path: string, body?: unknown, target = env) =>
  app.request(
    path,
    {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    },
    target,
    ctx,
  );

describe("stored key scopes", () => {
  it.each(["not json", "", '"data:write"', "{}", "[1]"])(
    "grants nothing for %j",
    async (scopes) => {
      await addKey("damaged", scopes);
      expect((await send("damaged", "/worlds")).status).toBe(403);
      const query = "INSERT DATA { <urn:a> <urn:b> 1 }";
      const path = `/worlds/${WORLD}/sparql`;
      expect((await send("damaged", path, { query })).status).toBe(403);
    },
  );

  it("still lists the namespace's keys, so they can be revoked", async () => {
    await addKey("damaged", "not json");
    await addKey("sound", '["data:read"]');
    const res = await send(ADMIN_KEY, "/api-keys?namespace=ns");
    expect(res.status).toBe(200);
    const { keys } = (await res.json()) as {
      keys: { uid: string; scopes: string[] }[];
    };
    expect(Object.fromEntries(keys.map((k) => [k.uid, k.scopes]))).toEqual({
      damaged: [],
      sound: ["data:read"],
    });
  });
});

it("compares a secret as a whole", async () => {
  expect(await sameSecret(ADMIN_KEY, ADMIN_KEY)).toBe(true);
  for (const other of ["", ADMIN_KEY.slice(0, -1), `${ADMIN_KEY}x`]) {
    expect(await sameSecret(other, ADMIN_KEY)).toBe(false);
  }
  expect((await send(ADMIN_KEY, "/api-keys")).status).toBe(200);
  expect((await send(`${ADMIN_KEY}x`, "/api-keys")).status).toBe(403);
});

describe("a database error", () => {
  const TEXT = "D1_ERROR: no such table: hidden_name: SQLITE_ERROR";

  /** The same database, whose reads of facts fail. */
  function broken(): Env {
    const DB = new Proxy(env.DB, {
      get(db, key) {
        const value: unknown = Reflect.get(db, key);
        if (key !== "prepare") {
          return typeof value === "function" ? value.bind(db) : value;
        }
        return (sql: string) => {
          if (/^\s*SELECT[\s\S]*\bFROM quads\b/i.test(sql)) {
            throw new Error(TEXT);
          }
          return db.prepare(sql);
        };
      },
    });
    return { ...env, DB };
  }

  it.each([
    ["/export", undefined],
    ["/sparql", { query: "SELECT * { ?s ?p ?o }" }],
  ])("is logged and not returned by %s", async (route, body) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await addKey("reader", '["data:read"]');
    const path = `/worlds/${WORLD}${route}`;
    const res = await send("reader", path, body, broken());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: {
        code: "INTERNAL",
        message: "Internal server error",
        retryable: false,
      },
    });
    expect(String(log.mock.lastCall)).toContain("hidden_name");
  });

  it("is told from a query's own error", async () => {
    expect(isDatabaseError(new Error("x", { cause: new Error(TEXT) }))).toBe(
      true,
    );
    expect(isDatabaseError(new Error(`Syntax error near "${TEXT}"`))).toBe(
      false,
    );
    await addKey("reader", '["data:read"]');
    const query = "SELECT nonsense";
    const res = await send("reader", `/worlds/${WORLD}/sparql`, { query });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Syntax error");
  });
});
