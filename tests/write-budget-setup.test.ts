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

it("leaves out only the setup statements of a batch", async () => {
  const { database } = fakeDatabase(7);
  const metered = meterDatabase(database, NS);
  await metered
    .prepare("CREATE INDEX IF NOT EXISTS idx_quads_world_graph ON quads(g)")
    .all();
  await metered.batch([
    metered.prepare("INSERT INTO chunks_fts(chunks_fts) SELECT 'rebuild'"),
    metered.prepare("INSERT INTO chunks (value) VALUES (?)").bind("CREATE"),
    metered.prepare("DELETE FROM worlds_data_plane_setup"),
    metered.prepare("INSERT OR IGNORE INTO quads (s) VALUES (?)").bind("s"),
  ]);
  expect(await rowsWrittenToday(envWith("100"), NS)).toBe(14);
});
