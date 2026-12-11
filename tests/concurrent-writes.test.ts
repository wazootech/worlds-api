import { describe, expect, it, vi } from "vitest";
import {
  db,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

// Runs the real @wazootech/worlds-cloudflare engine, with its waits between attempts.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

useCleanupHarness();

const call = (path: string, body: unknown) =>
  http(makeEnv(), "w-token", `/worlds/${WORLD_A}/${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });

describe("a write that always meets another one", () => {
  it.each([
    ["import", { data: "<urn:a> <urn:p> <urn:b> ." }],
    ["sparql", { query: "INSERT DATA { <urn:a> <urn:p> <urn:b> }" }],
  ])("gets a 409 and writes nothing (%s)", async (path, body) => {
    expect((await call(path, body)).status).toBe(200);
    db.raw.exec("DELETE FROM quads");
    // What the engine sees when the world changed after it was read.
    db.raw.exec(
      `CREATE TRIGGER busy BEFORE INSERT ON world_versions BEGIN
        SELECT RAISE(ABORT, 'NOT NULL constraint failed: world_versions.version');
      END`,
    );
    try {
      const res = await call(path, body);
      expect(res.status).toBe(409);
      expect(await readJson(res)).toEqual({
        error: {
          code: "CONCURRENT_WRITES",
          retryable: true,
          message:
            "Other writes kept changing this world. Nothing was written. Try again.",
        },
      });
    } finally {
      db.raw.exec("DROP TRIGGER busy");
    }
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM quads").get()).toEqual({
      n: 0,
    });
    expect((await call(path, body)).status).toBe(200);
  });
});
