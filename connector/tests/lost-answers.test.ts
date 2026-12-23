import { beforeAll, beforeEach, expect, it } from "vitest";
import { write } from "../src/database";
import type { Env } from "../src/env";
import { useConnector } from "./helpers/connector";
import { newId } from "./helpers/signed-client";

/** What happens to one batch: D1 does it or not, and its answer is lost. */
type Fault = "done, answer lost" | "not done" | "works";

const c = useConnector();
const add = { statements: [{ sql: "INSERT INTO log (n) VALUES (1)" }] };
let db: D1Database;

/** The real database, whose first batches have these faults. */
function flaky(...faults: Fault[]): D1Database {
  return {
    prepare: (sql: string) => db.prepare(sql),
    async batch(statements: D1PreparedStatement[]) {
      const fault = faults.shift() ?? "works";
      if (fault === "not done") throw new Error("Network connection lost.");
      const results = await db.batch(statements);
      if (fault === "works") return results;
      throw new Error("D1_ERROR: Network connection lost.");
    },
  } as unknown as D1Database;
}

const count = async () =>
  Number((await c.rows("SELECT count(*) AS n FROM log"))[0].n);
const codeOf = (database: D1Database, id: string) =>
  write(database, id, add).then(
    () => "worked",
    (error: { code: string }) => error.code,
  );

beforeAll(async () => {
  db = (await c.server.getWorker<Env>().getEnv()).DB;
  await c.write([{ sql: "CREATE TABLE log (n INTEGER)" }]);
});
beforeEach(async () => {
  await c.write([{ sql: "DELETE FROM log" }]);
});

it.each<[Fault[], string, string]>([
  // The look-up finds the ID, and a look-up that is lost can't.
  [["done, answer lost"], "ALREADY_APPLIED", "ALREADY_APPLIED"],
  [["done, answer lost", "not done"], "UNKNOWN", "ALREADY_APPLIED"],
  [["not done", "not done"], "UNKNOWN", "worked"],
  // It could still be on its way, so "not there" isn't "refused".
  [["not done"], "UNKNOWN", "worked"],
])(
  "after %j says %s, and the same ID finds out",
  async (faults, code, next) => {
    const id = newId();
    expect(await codeOf(flaky(...faults), id)).toBe(code);
    expect(await codeOf(db, id)).toBe(next);
    expect(await count()).toBe(1);
  },
);

it("doesn't say that a repeated write was refused when the look fails", async () => {
  const id = newId();
  expect(await codeOf(db, id)).toBe("worked");
  expect(await codeOf(flaky("works", "not done"), id)).toBe("UNKNOWN");
  expect(await count()).toBe(1);
});
