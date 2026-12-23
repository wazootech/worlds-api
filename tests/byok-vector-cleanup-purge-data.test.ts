import { describe, expect, it, vi } from "vitest";
import { deleteWorldData, indexChunksByWorld } from "@/lib/purge-data";
import { runPurgeSweep } from "@/lib/purge";
import {
  addWorld,
  db,
  importTurtle,
  KEPT,
  makeEnv,
  seedReadyWorld,
  useCleanupHarness,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";

// The real engine creates the data-plane tables on first import.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

const count = (sql: string, ...args: string[]) =>
  Number((db.raw.prepare(sql).get(...args) as { n: number }).n);
const rows = (table: string, worldId: string) =>
  count(`SELECT COUNT(*) AS n FROM ${table} WHERE world_id = ?`, worldId);
const ftsHits = () =>
  count("SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'quokka'");
const budgetOf = (batches: number, rows = 500) => ({
  batches,
  rows,
  until: Infinity,
});
const status = (worldId: string) =>
  (
    db.raw
      .prepare("SELECT purge_status FROM worlds WHERE world_id = ?")
      .get(worldId) as { purge_status: string }
  ).purge_status;

async function expire(worldId: string, at = "2000-01-01T00:00:00.000Z") {
  await db
    .prepare(
      "UPDATE worlds SET state = 'deleted', purge_status = 'pending', expire_time = ? WHERE world_id = ?",
    )
    .bind(at, worldId)
    .run();
}

async function seedTwoWorlds() {
  db.raw.exec("DELETE FROM world_inference");
  const env = makeEnv();
  await addWorld(WORLD_B, "ns-1");
  await seedReadyWorld(env, WORLD_A);
  await importTurtle(env, WORLD_B, KEPT);
  const now = new Date().toISOString();
  for (const id of [WORLD_A, WORLD_B]) {
    await db
      .prepare(
        "INSERT INTO world_inference (world_id, enabled, update_time) VALUES (?, 1, ?)",
      )
      .bind(id, now)
      .run();
  }
  return env;
}

/** The table @worlds/cloudflare 0.15.4 creates when a world opts in. */
function addProvenance(worldId: string, records: number) {
  db.raw.exec(
    "CREATE TABLE IF NOT EXISTS provenance (record_id INTEGER PRIMARY KEY, quad_id TEXT NOT NULL, type TEXT NOT NULL, recorded_at TEXT NOT NULL, writer TEXT, source TEXT, supersedes_quad_id TEXT, world_id TEXT NOT NULL)",
  );
  const insert = db.raw.prepare(
    "INSERT INTO provenance (quad_id, type, recorded_at, writer, world_id) VALUES (?, 'write', '2026-12-02T00:00:00.000Z', 'key-1', ?)",
  );
  for (let i = 0; i < records; i++) insert.run(`q2.${i}`, worldId);
}

describe("purge sweep deletes the purged world's data", () => {
  it("removes quads, chunks, FTS, inference and embedding rows, only for that world", async () => {
    const env = await seedTwoWorlds();
    expect(rows("quads", WORLD_A)).toBeGreaterThan(0);
    expect(rows("chunks", WORLD_A)).toBeGreaterThan(0);
    expect(rows("world_versions", WORLD_A)).toBe(1);
    expect(ftsHits()).toBe(1);
    await expire(WORLD_A);

    expect(await runPurgeSweep(env)).toEqual({ purged: 1, failed: 0 });

    for (const table of [
      "quads",
      "chunks",
      "world_versions",
      "world_inference",
      "world_embedding_state",
    ]) {
      expect(rows(table, WORLD_A), table).toBe(0);
    }
    expect(ftsHits()).toBe(0);
    expect(status(WORLD_A)).toBe("purged");
    expect(rows("quads", WORLD_B)).toBe(1);
    expect(rows("chunks", WORLD_B)).toBe(1);
    expect(rows("world_inference", WORLD_B)).toBe(1);
    expect(
      count(
        "SELECT COUNT(*) AS n FROM chunks_fts WHERE chunks_fts MATCH 'penguins'",
      ),
    ).toBe(1);
    expect(await runPurgeSweep(env)).toEqual({ purged: 0, failed: 0 });
  });

  it("removes provenance records, only for that world, across sweeps", async () => {
    const env = await seedTwoWorlds();
    addProvenance(WORLD_A, 1200);
    addProvenance(WORLD_B, 1);
    try {
      expect(
        await deleteWorldData(env, { worldId: WORLD_A }, budgetOf(1)),
      ).toBe(false);
      expect(rows("provenance", WORLD_A)).toBe(700);
      await expire(WORLD_A);
      expect(await runPurgeSweep(env)).toEqual({ purged: 1, failed: 0 });
      expect(rows("provenance", WORLD_A)).toBe(0);
      expect(rows("quads", WORLD_A)).toBe(0);
      expect(rows("provenance", WORLD_B)).toBe(1);
    } finally {
      db.raw.exec("DROP TABLE provenance");
    }
  });

  it("doesn't need the table that counts writes", async () => {
    const env = await seedTwoWorlds();
    db.raw.exec("DROP TABLE world_versions");
    expect(await deleteWorldData(env, { worldId: WORLD_A }, budgetOf(9))).toBe(
      true,
    );
    expect(rows("quads", WORLD_A)).toBe(0);
  });

  it("spends no round on provenance when no world has opted in", async () => {
    const env = await seedTwoWorlds();
    const budget = budgetOf(2);
    expect(await deleteWorldData(env, { worldId: WORLD_A }, budget)).toBe(true);
    expect(budget.batches).toBe(0);
    expect(rows("quads", WORLD_A)).toBe(0);
  });

  it("keeps data until the grace period has elapsed", async () => {
    const env = await seedTwoWorlds();
    await expire(WORLD_A, "2999-01-01T00:00:00.000Z");
    expect(await runPurgeSweep(env)).toEqual({ purged: 0, failed: 0 });
    expect(rows("quads", WORLD_A)).toBeGreaterThan(0);
    expect(status(WORLD_A)).toBe("pending");
  });

  it("leaves the world pending when a delete fails, then finishes on retry", async () => {
    const env = await seedTwoWorlds();
    await expire(WORLD_A);
    const real = env.DB;
    let fail = true;
    env.DB = new Proxy(real, {
      get: (target, key) =>
        key === "prepare"
          ? (sql: string) => {
              if (fail && sql.startsWith("DELETE FROM quads")) {
                throw new Error("d1 unavailable");
              }
              return target.prepare(sql);
            }
          : (target as never)[key],
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await runPurgeSweep(env)).toEqual({ purged: 0, failed: 1 });
    expect(status(WORLD_A)).toBe("pending");
    fail = false;
    expect(await runPurgeSweep(env)).toEqual({ purged: 1, failed: 0 });
    expect(rows("quads", WORLD_A)).toBe(0);
  });

  it("erases more than 5,000 facts in one sweep, next to live ones", async () => {
    const env = await seedTwoWorlds();
    db.raw
      .exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6000)
      INSERT INTO quads (quad_id, s, s_type, p, o, o_type, g, g_type, derived, world_id)
      SELECT 'bulk-' || i, 's' || i, 'n', 'p', 'o' || i, 'n', 'g', 'n', 0, '${WORLD_A}' FROM n`);
    await expire(WORLD_A);
    let queries = 0;
    let most = 0;
    const real = env.DB;
    const measured = (statement: object): object =>
      new Proxy(statement, {
        get: (target, key) => {
          const value = Reflect.get(target, key);
          if (key === "bind") {
            return (...args: unknown[]) => {
              if (typeof args[1] === "number") most = Math.max(most, args[1]);
              return measured(value(...args));
            };
          }
          if (key !== "run" && key !== "all" && key !== "first") return value;
          return () => (queries++, value());
        },
      });
    env.DB = new Proxy(real, {
      get: (target, key) =>
        key === "prepare"
          ? (sql: string) => measured(target.prepare(sql))
          : (target as never)[key],
    });

    expect(await runPurgeSweep(env)).toEqual({ purged: 1, failed: 0 });
    expect(rows("quads", WORLD_A)).toBe(0);
    expect(rows("quads", WORLD_B)).toBe(1);
    expect(queries).toBeLessThan(1000);
    expect(most).toBeLessThanOrEqual(1000);
  });

  it("deletes fewer rows at a time when D1 is slow, and stops in time", async () => {
    const env = await seedTwoWorlds();
    addProvenance(WORLD_A, 300);
    try {
      let now = 0;
      vi.spyOn(Date, "now").mockImplementation(() => (now += 200));
      const budget = { batches: 99, rows: 100, until: 1_500 };
      expect(await deleteWorldData(env, { worldId: WORLD_A }, budget)).toBe(
        false,
      );
      expect(budget.rows).toBeLessThan(100);
      expect(rows("provenance", WORLD_A)).toBeGreaterThan(0);
    } finally {
      db.raw.exec("DROP TABLE provenance");
    }
  });

  it("is bounded per run and resumes where it stopped", async () => {
    const env = await seedTwoWorlds();
    for (let i = 0; i < 1200; i++) {
      db.raw
        .prepare(
          "INSERT INTO quads (quad_id, s, s_type, p, o, o_type, g, g_type, derived, world_id) VALUES (?, 's', 'n', 'p', 'o', 'n', 'g', 'n', 0, ?)",
        )
        .run(`bulk-${i}`, WORLD_A);
    }
    const budget = budgetOf(2);
    expect(await deleteWorldData(env, { worldId: WORLD_A }, budget)).toBe(
      false,
    );
    expect(budget.batches).toBe(0);
    expect(rows("quads", WORLD_A)).toBeGreaterThan(0);

    expect(await deleteWorldData(env, { worldId: WORLD_A }, budgetOf(10))).toBe(
      true,
    );
    expect(rows("quads", WORLD_A)).toBe(0);
    expect(await deleteWorldData(env, { worldId: WORLD_A }, budgetOf(10))).toBe(
      true,
    );
    expect(rows("quads", WORLD_B)).toBe(1);
  });
});

it("the index for the purge still finds a fact's chunks by the fact", async () => {
  await seedTwoWorlds();
  await indexChunksByWorld(makeEnv().DB);
  const search = (sql: string) =>
    (db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).get() as { detail: string })
      .detail;
  // The engine's own statement before it writes a fact's chunks.
  expect(
    search("DELETE FROM chunks WHERE quad_id IN (?, ?) AND world_id = ?"),
  ).toMatch(/^SEARCH chunks USING .*quad_id=\?/);
  expect(
    search("SELECT chunk_id FROM chunks WHERE world_id = ? LIMIT ?"),
  ).toMatch(/^SEARCH chunks USING .*idx_chunks_world_quad \(world_id=\?\)/);
});
