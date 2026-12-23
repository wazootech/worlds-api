import { beforeAll, describe, expect, it } from "vitest";
import { useConnector } from "./helpers/connector";
import { newId } from "./helpers/signed-client";

const c = useConnector();
const all =
  "SELECT json_group_array(json_array(n, text)) FROM (SELECT * FROM facts ORDER BY n)";

/** Stores the result of a query as pages of about 20 KB, with one statement. */
const PAGES = `INSERT INTO wazoo_pieces (transfer, number, checksum, body)
  SELECT ?, dense_rank() OVER (ORDER BY page) - 1, '', body FROM (
    SELECT page, json_group_array(json(row) ORDER BY n) AS body FROM (
      SELECT n, row, sum(octet_length(row)) OVER (ORDER BY n) / 20000 AS page
      FROM (SELECT n, json_array(n, text) AS row FROM facts))
    GROUP BY page)`;

beforeAll(async () => {
  const rows = Array.from({ length: 2000 }, (_, n) => [n, `é${n} `.repeat(9)]);
  await c.write([
    { sql: "CREATE TABLE facts (n INTEGER PRIMARY KEY, text TEXT)" },
    {
      sql: "INSERT INTO facts SELECT value->>0, value->>1 FROM json_each(?)",
      args: [JSON.stringify(rows)],
    },
  ]);
});

describe("a result in pages", () => {
  it("stays as it was while someone else writes", async () => {
    const before = (await c.read([{ sql: all }], true)).text;
    const id = newId();
    const stored = await c.write([{ sql: PAGES, args: [id] }]);
    expect(stored.status).toBe(200);
    const numbers = await c.rows(
      "SELECT number FROM wazoo_pieces WHERE transfer = ? ORDER BY number",
      id,
    );
    expect(numbers.length).toBeGreaterThan(3);

    const rows: unknown[] = [];
    for (const { number } of numbers) {
      await c.write([
        { sql: "DELETE FROM facts WHERE n % 7 = ?", args: [number] },
        { sql: "UPDATE facts SET text = 'changed' WHERE n % 5 = 0" },
      ]);
      const sql =
        "SELECT body FROM wazoo_pieces WHERE transfer = ? AND number = ?";
      const page = await c.read([{ sql, args: [id, number] }], true);
      rows.push(...(JSON.parse(page.text) as unknown[]));
    }
    expect(rows).toEqual(JSON.parse(before));
    expect((await c.read([{ sql: all }], true)).text).not.toBe(before);
  });
});

describe("reading", () => {
  it("returns every kind of value that the engine sends", async () => {
    const vector = Buffer.from(new Float32Array([0.5, -1]).buffer);
    const args = ["é🦘", 1.5, null, { base64: vector.toString("base64") }];
    const [row] = await c.rows(
      "SELECT ? AS a, ? AS b, ? AS c, ? AS d",
      ...args,
    );
    expect(row).toEqual({ a: "é🦘", b: 1.5, c: null, d: [...vector] });
  });

  it("returns one result per statement, with what D1 reports", async () => {
    const add = { sql: "INSERT INTO facts VALUES (?, 'x')" };
    const { json } = await c.write([
      { ...add, args: [9001] },
      { ...add, args: [9002] },
      { sql: "SELECT count(*) AS n FROM facts WHERE n > 9000" },
    ]);
    expect(json.results).toHaveLength(3);
    expect(json.results?.[1].meta).toMatchObject({ changes: 1 });
    expect(json.results?.[2].results).toEqual([{ n: 2 }]);
  });

  it("passes on D1's message, which the engine reads", async () => {
    const { status, json } = await c.read([{ sql: "SELECT 1 FROM missing" }]);
    expect(status).toBe(500);
    expect(json.error?.code).toBe("DATABASE_ERROR");
    expect(json.error?.message).toContain("no such table: missing");
  });

  it("returns the errors that the engine reads", async () => {
    const add = "INSERT INTO strict (a) VALUES (?)";
    await c.write([
      { sql: "CREATE TABLE strict (a INTEGER NOT NULL UNIQUE)" },
      { sql: add, args: [1] },
    ]);
    const message = async (sql: string, args: unknown[] = []) =>
      (await c.write([{ sql, args }])).json.error?.message;
    expect(await message(add, [1])).toBe("UNIQUE constraint failed: strict.a");
    expect(await message(add, [null])).toBe(
      "NOT NULL constraint failed: strict.a",
    );
    expect(await message("SELECT b FROM strict")).toBe("no such column: b");
    expect(await message("INSERT INTO strict (b) VALUES (1)")).toBe(
      "table strict has no column named b",
    );
  });

  it.each([
    ["a JSON path", "SELECT json_extract('{}', ?)", "Turin"],
    ["a full-text query", "SELECT * FROM words WHERE words MATCH ?", '"Turin'],
    ["a column filter", "SELECT * FROM words WHERE words MATCH ?", "Turin:x"],
    [
      "an imitated error",
      "SELECT * FROM words WHERE words MATCH ?",
      '"UNIQUE constraint failed: wazoo_requests.id":x',
    ],
  ])("doesn't repeat an argument: %s", async (_name, sql, argument) => {
    const table = "CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(word)";
    await c.write([{ sql: table }]);
    for (const run of [c.read, c.write]) {
      const { json } = await run([{ sql, args: [argument] }]);
      expect(json.error).toEqual({
        code: "DATABASE_ERROR",
        message: "The database refused a statement",
      });
    }
  });

  it("says when a text has no row", async () => {
    const sql = "SELECT text FROM facts WHERE n = -1";
    expect((await c.read([{ sql }], true)).code).toBe("NOT_FOUND");
  });

  it("creates its tables again when someone deleted them", async () => {
    await c.write([{ sql: "DROP TABLE wazoo_requests" }]);
    expect((await c.write([{ sql: "SELECT 1" }])).status).toBe(200);
  });

  it.each([
    "nonsense",
    "[]",
    "{}",
    '{"statements":[]}',
    '{"statements":[null]}',
    '{"statements":[{"sql":1}]}',
    '{"statements":[{"sql":"SELECT ?","args":[true]}]}',
    '{"statements":[{"sql":"SELECT ?","args":[{"base64":"*"}]}]}',
    '{"statements":[{"sql":"SELECT 1"}],"transfer":{"pieces":0}}',
  ])("refuses the body %s", async (body) => {
    const answer = await c.send("POST", "/v1/write", body);
    expect([answer.status, answer.code]).toEqual([400, "INVALID_REQUEST"]);
  });
});
