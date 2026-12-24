import { beforeEach, expect, it, vi } from "vitest";
import { hasText } from "@/lib/embeddings/vector-coverage";
import {
  db,
  importTurtle,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";

useCleanupHarness();
beforeEach(() => importTurtle(makeEnv(), WORLD_A, "one"));

/** Indexes that lead with the world, as wazootech/worlds-sdk-ts#489 plans. */
const INDEXES = {
  object: "world_id, o, p, quad_id",
  subject: "world_id, s, p, quad_id",
  predicate: "world_id, p, g, quad_id",
  graph: "world_id, g, quad_id",
};
const NAMES = Object.keys(INDEXES) as (keyof typeof INDEXES)[];

/** How SQLite reads the facts for hasText. */
async function plan() {
  const spy = vi.spyOn(db, "prepare");
  expect(await hasText(db as never, WORLD_A)).toBe(true);
  const [sql] = spy.mock.calls.at(-1)!;
  spy.mockRestore();
  const rows = db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all();
  return (rows as { detail: string }[]).map(({ detail }) => detail);
}

it.each([[[]], ...NAMES.map((name) => [[name]]), [NAMES]])(
  "looks at the facts in the order of their IDs with the indexes %j",
  async (names) => {
    for (const name of names) {
      db.raw.exec(`CREATE INDEX by_${name} ON quads(${INDEXES[name]})`);
    }
    const steps = await plan();
    // The key of the table, UNIQUE (world_id, quad_id), so nothing is sorted.
    expect(steps[0]).toBe(
      "SEARCH q USING COVERING INDEX sqlite_autoindex_quads_1 (world_id=?)",
    );
    expect(steps.join()).not.toMatch(/TEMP B-TREE/);
  },
);
