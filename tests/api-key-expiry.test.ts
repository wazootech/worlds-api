import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/app";
import type { Env } from "@/env";
import { sha256Hex } from "@/lib/crypto";
import {
  assertControlPlaneSchema,
  ensureControlPlaneSchema,
} from "@/lib/d1-schema";
import { createSqliteD1 } from "./helpers/sqlite-d1";

const ADMIN_KEY = "fixture-admin-key";
const ISSUED_AT = "2026-11-19T12:00:00.000Z";
const MAX_TTL_SECONDS = 2_592_000;
const CLOCK_SKEW_MS = 5_000;
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let env: Env;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(ISSUED_AT));
  env = {
    DB: createSqliteD1() as unknown as Env["DB"],
    WORLDS_API_ADMIN_KEY: ADMIN_KEY,
    RATE_LIMIT_RPM: "0",
  };
  await ensureControlPlaneSchema(env.DB);
});

afterEach(() => vi.useRealTimers());

const listWorlds = (token: string) =>
  app.request(
    "/worlds",
    { headers: { Authorization: `Bearer ${token}` } },
    env,
    ctx,
  );

const createKey = (body: Record<string, unknown> = {}, token = ADMIN_KEY) =>
  app.request(
    "/api-keys",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ namespace: "test-namespace", ...body }),
    },
    env,
    ctx,
  );

async function issuedKey(body: Record<string, unknown> = {}) {
  const response = await createKey(body);
  expect(response.status).toBe(201);
  return (await response.json()) as {
    token: string;
    uid: string;
    expiresAt: string;
  };
}

describe("API key expiry", () => {
  it.each([undefined, MAX_TTL_SECONDS])(
    "allows the maximum TTL with input %s",
    async (ttlSeconds) => {
      const key = await issuedKey({ ttlSeconds });
      expect(key.expiresAt).toBe("2026-12-19T12:00:00.000Z");
    },
  );

  it.each([0, -1, 1.5, "60", null, MAX_TTL_SECONDS + 1])(
    "rejects an invalid TTL of %s",
    async (ttlSeconds) => {
      expect((await createKey({ ttlSeconds })).status).toBe(400);
    },
  );

  it("lists the expiry and denies access after the clock-skew window", async () => {
    const key = await issuedKey({ ttlSeconds: 1, scopes: ["data:read"] });
    expect(key.expiresAt).toBe("2026-11-19T12:00:01.000Z");

    const listed = await app.request(
      "/api-keys",
      { headers: { Authorization: `Bearer ${ADMIN_KEY}` } },
      env,
      ctx,
    );
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject({
      keys: [
        {
          uid: key.uid,
          scopes: ["data:read"],
          createTime: ISSUED_AT,
          expiresAt: key.expiresAt,
        },
      ],
    });
    expect((await createKey({}, key.token)).status).toBe(403);

    const cutoff = Date.parse(key.expiresAt) + CLOCK_SKEW_MS;
    vi.setSystemTime(new Date(cutoff - 1));
    expect((await listWorlds(key.token)).status).toBe(200);
    vi.setSystemTime(new Date(cutoff));
    expect((await listWorlds(key.token)).status).toBe(401);
  });

  it("refuses a revoked key, and leaves the others", async () => {
    const revoked = await issuedKey();
    const other = await issuedKey();
    expect((await listWorlds(revoked.token)).status).toBe(200);
    const res = await app.request(
      `/api-keys/${revoked.uid}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${ADMIN_KEY}` } },
      env,
      ctx,
    );
    expect(res.status).toBe(204);
    expect((await listWorlds(revoked.token)).status).toBe(401);
    expect((await listWorlds(other.token)).status).toBe(200);
  });

  it("enforces the scope issued by the admin and rejects unknown scopes", async () => {
    expect((await createKey({ scopes: ["data:delete"] })).status).toBe(400);
    const readKey = await issuedKey({ scopes: ["data:read"] });
    const writeKey = await issuedKey({ scopes: ["data:write"] });
    expect((await listWorlds(readKey.token)).status).toBe(200);
    expect((await listWorlds(writeKey.token)).status).toBe(403);
    const createWorld = await app.request(
      "/worlds",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${readKey.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ displayName: "Read-only key test" }),
      },
      env,
      ctx,
    );
    expect(createWorld.status).toBe(403);
    expect(await createWorld.json()).toMatchObject({
      error: {
        code: "FORBIDDEN",
        message: expect.stringContaining("data:write"),
      },
    });
  });

  it.each([false, true])(
    "revokes unbounded keys and preserves bounded keys (column already exists: %s)",
    async (columnAlreadyExists) => {
      const bounded = columnAlreadyExists
        ? await issuedKey({ ttlSeconds: 60, scopes: ["data:read"] })
        : undefined;
      if (!columnAlreadyExists) {
        await env.DB.prepare(
          "ALTER TABLE api_keys DROP COLUMN expires_at",
        ).run();
        await expect(assertControlPlaneSchema(env.DB)).rejects.toThrow(
          /missing columns: expires_at/,
        );
      }
      const legacyToken = "fixture-legacy-key";
      await env.DB.prepare(
        "INSERT INTO api_keys (uid, key_hash, namespace) VALUES ('legacy', ?, 'test-namespace')",
      )
        .bind(await sha256Hex(legacyToken))
        .run();
      if (columnAlreadyExists) {
        expect((await listWorlds(legacyToken)).status).toBe(401);
      }

      await Promise.all([
        ensureControlPlaneSchema(env.DB),
        ensureControlPlaneSchema(env.DB),
      ]);
      await assertControlPlaneSchema(env.DB);
      const legacyRow = () =>
        env.DB.prepare(
          "SELECT revoked_at, expires_at FROM api_keys WHERE uid = 'legacy'",
        ).first();
      const revoked = await legacyRow();
      expect(revoked).toEqual({
        revoked_at: expect.any(String),
        expires_at: null,
      });
      expect((await listWorlds(legacyToken)).status).toBe(401);

      const replacement =
        bounded ?? (await issuedKey({ ttlSeconds: 60, scopes: ["data:read"] }));
      await ensureControlPlaneSchema(env.DB);
      expect(await legacyRow()).toEqual(revoked);
      expect((await listWorlds(replacement.token)).status).toBe(200);
      const listed = await app.request(
        "/api-keys",
        { headers: { Authorization: `Bearer ${ADMIN_KEY}` } },
        env,
        ctx,
      );
      expect(await listed.json()).toMatchObject({
        keys: [{ uid: replacement.uid, expiresAt: replacement.expiresAt }],
      });
    },
  );

  it("rolls back adding the expiry column when revocation fails", async () => {
    await env.DB.exec(`
      ALTER TABLE api_keys DROP COLUMN expires_at;
      INSERT INTO api_keys (uid, key_hash, namespace) VALUES ('legacy', 'fixture-hash', 'test-namespace');
      CREATE TRIGGER fail_revocation BEFORE UPDATE OF revoked_at ON api_keys
      BEGIN SELECT RAISE(ABORT, 'fixture revocation failure'); END;
    `);
    await expect(ensureControlPlaneSchema(env.DB)).rejects.toThrow(
      /fixture revocation failure/,
    );
    await expect(assertControlPlaneSchema(env.DB)).rejects.toThrow(
      /missing columns: expires_at/,
    );
    expect(
      await env.DB.prepare(
        "SELECT revoked_at FROM api_keys WHERE uid = 'legacy'",
      ).first(),
    ).toEqual({ revoked_at: null });
  });
});
