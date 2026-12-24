import { beforeEach, expect, it } from "vitest";
import { clearSdkCache, getWorldSdk } from "@/lib/world-db";
import {
  meterDatabase,
  rowsWrittenToday,
  setNamespaceWriteBudget,
} from "@/lib/write-budget";
import {
  envWith,
  fakeDatabase,
  NS,
  useBudgetDb,
} from "./helpers/write-budget-harness";
import type { SqliteD1 } from "./helpers/sqlite-d1";

useBudgetDb();
beforeEach(() => clearSdkCache());

const ROWS = 1000;
const WRITES = /^\s*(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)/i;

/** An environment whose database reports 1,000 written rows for every write. */
function envThatReports() {
  const env = envWith();
  const db: SqliteD1 = env.DB;
  const written: string[] = [];
  const report = (sql: string, result: any) => {
    if (WRITES.test(sql)) written.push(sql);
    const rows_written = WRITES.test(sql) ? ROWS : 0;
    return { ...result, meta: { ...result.meta, rows_written } };
  };
  const wrap = (statement: any): any => ({
    ...statement,
    bind: (...values: unknown[]) => wrap(statement.bind(...values)),
    all: async () => report(statement.__sql, await statement.all()),
    run: async () => report(statement.__sql, await statement.run()),
  });
  const DB = {
    ...db,
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: async (statements: any[]) => {
      const results = await db.batch(statements);
      return results.map((result, i) => report(statements[i].__sql, result));
    },
  };
  return { env: { ...env, DB }, db, written };
}

const openAs = (env: any, worldId: string, namespace: string) =>
  getWorldSdk(env, { worldId, namespace } as never);

it("counts setup and repair of the shared database for nobody", async () => {
  const { env, db, written } = envThatReports();
  await setNamespaceWriteBudget(env, NS, 50_000);

  const sdk = await openAs(env, "w_a", NS);
  expect(written.some((sql) => sql.startsWith("CREATE TABLE"))).toBe(true);
  expect(await rowsWrittenToday(env, NS)).toBe(0);

  // The facts of a customer still count.
  db.raw.exec(
    `INSERT INTO worlds (world_id, namespace, display_name, embedding_model) VALUES ('w_a', '${NS}', 'A', 'm')`,
  );
  await sdk.sparql({
    query: 'INSERT DATA { <urn:s> <urn:p> "text to search" }',
  });
  const facts = await rowsWrittenToday(env, NS);
  expect(facts).toBeGreaterThanOrEqual(ROWS);

  // A lost search index is filled again for all worlds, by the next to open it.
  db.raw.exec("DROP TRIGGER chunks_ai; DROP TABLE chunks_fts");
  clearSdkCache();
  written.length = 0;
  await openAs(env, "w_b", NS);
  expect(written.some((sql) => sql.includes("'rebuild'"))).toBe(true);
  expect(await rowsWrittenToday(env, NS)).toBe(facts);
});

// As the engine writes them.
const SETUP = [
  "CREATE INDEX IF NOT EXISTS idx_quads_world_graph ON quads(world_id, g)",
  "ALTER TABLE quads ADD COLUMN o_direction TEXT",
  "DROP INDEX idx_quads_world_graph",
  "INSERT OR IGNORE INTO worlds_data_plane_schema (version) VALUES (?)",
  "INSERT INTO worlds_data_plane_setup (variant, version) SELECT ?1, 0",
  "UPDATE worlds_data_plane_setup SET version = version + 1",
  "DELETE FROM worlds_data_plane_setup WHERE variant = ?",
  "INSERT INTO chunks_fts(chunks_fts) SELECT 'rebuild'",
];
const CHARGED = [
  "INSERT OR IGNORE INTO quads (quad_id) VALUES (?)",
  "INSERT OR REPLACE INTO quads (quad_id) VALUES (?)",
  "INSERT INTO chunks (value) VALUES (?)",
  "INSERT INTO chunks (value) SELECT 'CREATE INDEX' WHERE ? = 1",
  "INSERT INTO provenance (quad_id) VALUES (?)",
  "INSERT INTO world_versions (world_id, version) VALUES (?, 1) ON CONFLICT (world_id) DO UPDATE SET version = version + 1",
  "UPDATE provenance SET supersedes_quad_id = NULL WHERE quad_id = ?",
  "DELETE FROM quads WHERE quad_id IN (?)",
  "DELETE FROM chunks WHERE quad_id IN (?)",
  "DELETE FROM provenance WHERE commit_id = ?",
  "DELETE FROM world_versions WHERE world_id = ?",
  "WITH ids AS (SELECT ?) DELETE FROM quads WHERE quad_id IN ids",
];
const ALL = [
  ...SETUP.map((sql) => ({ sql, rows: 0 })),
  ...CHARGED.map((sql) => ({ sql, rows: 7 })),
];

it.each(ALL)("counts $rows rows of 7 for: $sql", async ({ sql, rows }) => {
  const metered = meterDatabase(fakeDatabase(7).database, NS);
  const counted = async (write: () => Promise<unknown>) => {
    const before = await rowsWrittenToday(envWith("100"), NS);
    await write();
    return (await rowsWrittenToday(envWith("100"), NS)) - before;
  };
  expect(await counted(() => metered.prepare(sql).all())).toBe(rows);
  expect(await counted(() => metered.prepare(sql).bind("x").all())).toBe(rows);
  const bound = metered.prepare(sql).bind("CREATE");
  expect(await counted(() => bound.run())).toBe(rows);
  expect(await counted(() => metered.batch([bound]))).toBe(rows);
});

it("counts each statement of a batch by itself, and not its guard", async () => {
  const { database, statement } = fakeDatabase(7);
  const rows = CHARGED.length * 7;
  for (const statements of [ALL, [...ALL].reverse()]) {
    for (const guard of [undefined, statement]) {
      const before = await rowsWrittenToday(envWith("100"), NS);
      const metered = meterDatabase(database, NS, guard);
      const batch = statements.map(({ sql }) => metered.prepare(sql));
      expect(await metered.batch(batch)).toHaveLength(ALL.length);
      const after = await rowsWrittenToday(envWith("100"), NS);
      expect(after - before).toBe(rows);
    }
  }
});
