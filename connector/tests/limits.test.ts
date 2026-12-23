import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { read, write } from "../src/database";
import type { Env } from "../src/env";
import { storePiece } from "../src/transfers";
import { useConnector } from "./helpers/connector";
import { newId } from "./helpers/signed-client";

const c = useConnector();
let db: D1Database;
beforeAll(async () => {
  db = (await c.server.getWorker<Env>().getEnv()).DB;
  await c.write([{ sql: "CREATE TABLE log (n INTEGER)" }]);
});
beforeEach(async () => {
  await c.write([{ sql: "DELETE FROM log" }]);
});

const DAILY = (kind: string) =>
  `D1_ERROR: Your account has exceeded D1's free tier daily row ${kind} limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue. See https://developers.cloudflare.com/d1/platform/limits/ for more details.`;
/** The texts in https://developers.cloudflare.com/d1/observability/debug-d1/ */
const LIMITS = [
  ["ROWS_READ_LIMIT", DAILY("read")],
  ["ROWS_WRITTEN_LIMIT", DAILY("write")],
  ["DATABASE_FULL", "D1_ERROR: Exceeded maximum DB size."],
  ["DATABASE_FULL", "D1_ERROR: Exceeded maximum DB size: SQLITE_FULL"],
  [
    "STORAGE_FULL",
    "D1_ERROR: Your account has exceeded D1's maximum account storage limit, please contact Cloudflare to raise your limit",
  ],
];

const add = { statements: [{ sql: "INSERT INTO log (n) VALUES (1)" }] };
const count = async () =>
  Number((await c.rows("SELECT count(*) AS n FROM log"))[0].n);

/** The real database, whose first batches end like this instead. */
function failing(...faults: Array<string | "works">): D1Database {
  return {
    prepare: (sql: string) => db.prepare(sql),
    async batch(statements: D1PreparedStatement[]) {
      const fault = faults.shift() ?? "works";
      if (fault === "works") return db.batch(statements);
      if (!fault.startsWith("done: ")) throw new Error(fault);
      await db.batch(statements);
      throw new Error(fault.slice(6));
    },
  } as unknown as D1Database;
}
const failure = (run: Promise<unknown>) =>
  run.then(
    () => "worked",
    ({ code, message, details }) => ({ code, message, ...details }),
  );

describe.each(LIMITS)("%s", (code, text) => {
  const known = { code, message: expect.not.stringContaining("Your account") };

  it("is told for a read, and for a piece", async () => {
    expect(await failure(read(failing(text), add))).toEqual(known);
    const piece = storePiece(failing(text), newId(), 0, {
      checksum: "",
      body: "",
    });
    expect(await failure(piece)).toEqual(known);
  });

  it("is told for a write that surely wasn't done", async () => {
    const id = newId();
    expect(await failure(write(failing(text), id, add))).toEqual(known);
    expect(await count()).toBe(0);
    expect(await failure(write(db, id, add))).toBe("worked");
  });

  it("stays unknown when the look fails too, but names the limit", async () => {
    const id = newId();
    const blocked = write(failing(text, text), id, add);
    expect(await failure(blocked)).toMatchObject({
      code: "UNKNOWN",
      limit: code,
    });
  });

  it("is never told for a write that was done", async () => {
    const done = write(failing(`done: ${text}`), newId(), add);
    expect(await failure(done)).toMatchObject({ code: "ALREADY_APPLIED" });
    expect(await count()).toBe(1);
  });
});

it.each([
  "D1_ERROR: Your account has used up its rows.",
  "D1_ERROR: D1 DB is overloaded. Too many requests queued.",
  // A statement can't imitate a limit with its own text.
  "D1_ERROR: malformed JSON: Exceeded maximum DB size.",
])("keeps the result of a write unknown after: %s", async (text) => {
  const failed = await failure(write(failing(text), newId(), add));
  expect(failed).toEqual({ code: "UNKNOWN", message: expect.any(String) });
});

it("undoes the whole batch when one statement in the middle fails", async () => {
  const sql = add.statements[0].sql;
  const middle = [{ sql }, { sql: "INSERT INTO nowhere VALUES (1)" }, { sql }];
  expect(
    await failure(write(db, newId(), { statements: middle })),
  ).toMatchObject({ code: "DATABASE_ERROR" });
  expect(await count()).toBe(0);
});
