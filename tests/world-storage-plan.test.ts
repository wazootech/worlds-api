import { expect, it, vi } from "vitest";
import { clearSdkCache } from "@/lib/world-db";
import { afterMeasuring } from "@/lib/world-storage/measure";
import {
  db,
  importTurtle,
  makeEnv,
  sparql,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

useCleanupHarness();

// The index comes with the first count of a world's storage.
const count = (env: ReturnType<typeof makeEnv>) =>
  afterMeasuring(
    env,
    { worldId: WORLD_A, namespace: "ns-1" },
    async () => null,
  );

const plan = (sql: string) =>
  (
    db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]
  ).map(({ detail }) => detail);

it("finds the chunks of a fact by the fact, not by its world", async () => {
  await importTurtle(makeEnv(), WORLD_A, "one");
  await count(makeEnv());
  const indexes = db.raw
    .prepare("SELECT name FROM sqlite_master WHERE tbl_name = 'chunks'")
    .all();
  expect(indexes).toContainEqual({ name: "idx_chunks_world_quad" });
  const [search] = plan(
    "DELETE FROM chunks WHERE quad_id IN (?, ?) AND world_id = ?",
  );
  expect(search).toMatch(/^SEARCH chunks USING .*quad_id=\?/);
});

// D1 bills the rows a query reads, and SQLite only shows them as a plan: a
// table that is read by its world alone is read whole. Only chunks: the new
// index is theirs.
it("reads no more for a write when the world is larger", async () => {
  const env = makeEnv();
  await importTurtle(env, WORLD_A, "one");
  await count(env);
  const spy = vi.spyOn(db, "prepare");
  const writes = [
    () => importTurtle(env, WORLD_A, "two"),
    () => sparql(env, WORLD_A, 'INSERT DATA { <urn:a> <urn:p> "three" }'),
    () => sparql(env, WORLD_A, 'DELETE DATA { <urn:a> <urn:p> "three" }'),
  ];
  for (const write of writes) {
    clearSdkCache();
    expect((await write()).status).toBe(200);
  }
  const statements = new Set(spy.mock.calls.map(([sql]) => sql));
  spy.mockRestore();
  const reads = [...statements]
    .filter(
      (sql) => /\bchunks\b/.test(sql) && !/^\s*(CREATE|PRAGMA)/i.test(sql),
    )
    .flatMap((sql) => plan(sql).map((detail) => ({ sql, detail })));
  expect(reads.length).toBeGreaterThan(0);
  const whole = reads.filter(({ detail }) =>
    /^(SCAN chunks\b|SEARCH chunks .*\(world_id=\?\)$)/.test(detail),
  );
  expect(whole).toEqual([]);
});
