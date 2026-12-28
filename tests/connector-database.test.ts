import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectorClient } from "@/lib/connector/client";
import { connectorDatabase } from "@/lib/connector/database";
import { WorldDatabaseUnavailableError } from "@/lib/fact-store/unavailable";
import {
  CONNECTION,
  loseAnswers,
  useConnectorNetwork,
} from "./helpers/connector-network";

vi.setConfig({ testTimeout: 60_000 });
const network = useConnectorNetwork();
const db = connectorDatabase(
  new ConnectorClient(async () => network.access, CONNECTION),
);

const INSERT = "INSERT INTO quads (id, body, vector, n) VALUES (?, ?, ?, ?)";
const insert = (id: string, body: unknown, vector?: unknown, n: unknown = 1) =>
  db.prepare(INSERT).bind(id, body, vector ?? null, n);
const many = (count: number, body = "some text") =>
  Array.from({ length: count }, (_, i) => insert(`q${i}`, body, null, i));
const count = async () =>
  (await network.database
    .prepare("SELECT count(*) AS n FROM quads")
    .first<number>("n")) ?? 0;

beforeAll(async () => {
  await db.batch([
    db.prepare(
      "CREATE TABLE quads (id TEXT PRIMARY KEY, body TEXT NOT NULL, vector BLOB, n, world_id TEXT DEFAULT 'w')",
    ),
  ]);
});
beforeEach(async () => {
  await network.database.prepare("DELETE FROM quads").run();
  await network.database.prepare("DELETE FROM wazoo_pieces").run();
  network.sent = [];
  network.ids = [];
});

describe("the same as a D1 binding", () => {
  const VALUES = [
    "",
    "t1",
    "b1",
    "-",
    'it\'s "quoted" \\ \n \u0000 end',
    "é 漢 😀",
    "half \uD83D of a pair",
    "x".repeat(300_000),
    "😀".repeat(200_000),
  ];

  it.each([1, 60])("stores and returns every value, in %i rows", async (n) => {
    const bytes = new Uint8Array([0, 1, 127, 128, 255]);
    const rows = Array.from({ length: n }, (_, i) =>
      insert(`v${i}`, VALUES[i % VALUES.length], i % 2 ? bytes : null, i / 2),
    );
    await db.batch(rows);
    const viaConnector = await db
      .prepare("SELECT * FROM quads ORDER BY id")
      .all();
    const { results } = await network.database
      .prepare("SELECT * FROM quads ORDER BY id")
      .all();
    expect(results.length).toBe(n);
    expect(viaConnector.results).toEqual(results);
    for (const row of results as Array<{ id: string; body: string }>) {
      const text = VALUES[Number(row.id.slice(1)) % VALUES.length];
      expect(row.body === text.replace("\uD83D ", "\uFFFD ")).toBe(true);
    }
  });

  it("reads one row, one column, and raw rows", async () => {
    await insert("a", "text").run();
    const query = db.prepare("SELECT id, body FROM quads WHERE id = ?");
    expect(await query.bind("a").first()).toEqual({ id: "a", body: "text" });
    expect(await query.bind("a").first("body")).toBe("text");
    expect(await query.bind("b").first()).toBeNull();
    expect(await query.bind("a").raw()).toEqual([["a", "text"]]);
    await expect(query.bind("a").first("nothing")).rejects.toThrow("NOTFOUND");
  });

  it("reports the changes of one statement and of a batch", async () => {
    await db.batch(many(300));
    const some = db.prepare("DELETE FROM quads WHERE n < ?").bind(10);
    expect((await some.run()).meta.changes).toBe(10);
    const results = await db.batch([...many(2), ...many(300)].slice(2, 12));
    expect(results.map(({ meta }) => meta.changes)).toEqual(
      Array.from({ length: 10 }, () => 1),
    );
  });

  it("keeps the errors that the engine reads, and hides the rest", async () => {
    const run = (sql: string) => db.prepare(sql).all();
    await expect(run("SELECT * FROM absent")).rejects.toThrow(
      "D1_ERROR: no such table: absent",
    );
    await expect(insert("a", null).run()).rejects.toThrow(
      "NOT NULL constraint failed: quads.body",
    );
    await expect(run("SELECT json('a secret fact')")).rejects.toThrow(
      /^D1_ERROR: DATABASE_ERROR \(\d+ characters\)$/,
    );
  });
});

describe("large writes", () => {
  it("are complete, in few requests and without leftovers", async () => {
    await db.batch(many(5_000, "x".repeat(150)));
    expect(await count()).toBe(5_000);
    expect(network.sent.filter((path) => path.startsWith("PUT"))).toHaveLength(
      7,
    );
    const left = await network.database
      .prepare("SELECT count(*) AS n FROM wazoo_pieces")
      .first("n");
    expect(left).toBe(0);
  });

  it("run in their order, with the kinds of statements mixed", async () => {
    const remove = (ids: string[], world = "w") =>
      db
        .prepare(
          `DELETE FROM quads WHERE id IN (${ids.map(() => "?").join(", ")}) AND world_id = ?`,
        )
        .bind(...ids, world);
    const ids = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => `q${i + from}`);
    await db.batch([
      ...many(200, "first"),
      remove(ids(0, 99)),
      remove(ids(99, 150)),
      remove(ids(150, 160), "another world"),
      ...many(50, "second"),
      db.prepare("UPDATE quads SET n = 7 WHERE id = 'q0'"),
    ]);
    const { results } = await network.database
      .prepare("SELECT body, count(*) AS n FROM quads GROUP BY body")
      .all();
    expect(results).toEqual([
      { body: "first", n: 50 },
      { body: "second", n: 50 },
    ]);
    expect(await insertedValue("q0")).toBe(7);
  });

  const insertedValue = (id: string) =>
    network.database
      .prepare("SELECT n FROM quads WHERE id = ?")
      .bind(id)
      .first("n");

  it("change nothing when one statement fails", async () => {
    const batch = [...many(500), insert("bad", null)];
    await expect(db.batch(batch)).rejects.toThrow("NOT NULL constraint");
    expect(await count()).toBe(0);
  });

  it("accept arguments longer than a piece in any statement", async () => {
    const long = "é😀".repeat(150_000);
    const list = JSON.stringify(Array.from({ length: 40_000 }, (_, i) => i));
    await db.batch([
      insert("long", long),
      db
        .prepare(
          "UPDATE quads SET n = (SELECT count(*) FROM json_each(?)), vector = ? WHERE id = 'long' AND body != '?'",
        )
        .bind(list, new Uint8Array(200_000).fill(171)),
    ]);
    const row = await network.database
      .prepare("SELECT body, n, hex(vector) AS v FROM quads")
      .first<{ body: string; n: number; v: string }>();
    expect(row?.body === long).toBe(true);
    expect(row?.n).toBe(40_000);
    expect(row?.v === "AB".repeat(200_000)).toBe(true);
  });
});

describe("large results", () => {
  it.each([
    [1_000, 100, 0],
    [3_000, 1_000, 16],
  ])("%i rows of %i bytes are exact", async (rows, size, pages) => {
    await db.batch(many(rows, "é".repeat(size / 2)));
    network.sent = [];
    const query = "SELECT id, body, n FROM quads WHERE n >= ? ORDER BY n DESC";
    const { results } = await db.prepare(query).bind(5).all();
    const expected = await network.database.prepare(query).bind(5).all();
    expect(results.length).toBe(rows - 5);
    expect(JSON.stringify(results) === JSON.stringify(expected.results)).toBe(
      true,
    );
    // The first try is JSON, and only once. Then one text, or a count and pages.
    const reads = network.sent.filter((path) => path === "POST /v1/read");
    expect(reads).toHaveLength(pages + 2);
  });
});

it("keeps long decimals, also in more than 100 rows", async () => {
  await db.batch(many(120).map((_, i) => insert(`d${i}`, "", null, 0.1 + 0.2)));
  const query = "SELECT n FROM quads";
  expect(await db.prepare(`${query} LIMIT 1`).first("n")).toBe(0.1 + 0.2);
  const { results } = await db.prepare(query).all<{ n: number }>();
  expect(new Set(results.map(({ n }) => n))).toEqual(new Set([0.1 + 0.2]));
});

describe("a network that fails", () => {
  it("writes once when answers are lost", async () => {
    network.fault = loseAnswers(2, /write|transfers/);
    await db.batch(many(5_000, "x".repeat(150)));
    expect(await count()).toBe(5_000);
  });

  it("asks again with the same ID until a write's result is known", async () => {
    let unknown = 3;
    network.fault = async (send) => {
      const response = await send();
      if (unknown-- <= 0) return response;
      const error = { code: "UNKNOWN", message: "Ask again" };
      const headers = { "X-Wazoo-Connector": "1" };
      return Response.json({ error }, { status: 503, headers });
    };
    network.ids = [];
    await db.batch(many(10));
    expect(network.ids).toHaveLength(4);
    expect(new Set(network.ids).size).toBe(1);
    expect(await count()).toBe(10);
  });

  it("does not guess what a statement changed", async () => {
    await db.batch(many(10));
    network.fault = loseAnswers(1);
    const one = db.prepare("DELETE FROM quads WHERE n < 5").run();
    await expect(one).rejects.toBeInstanceOf(WorldDatabaseUnavailableError);
    expect(await count()).toBe(5);
  });

  it.each<[string, () => Response]>([
    ["another page", () => new Response("Hello")],
    ["a redirect", () => Response.redirect("https://example.com/", 302)],
    [
      "nonsense from the connector",
      () => new Response("[]", { headers: { "X-Wazoo-Connector": "1" } }),
    ],
  ])("is unavailable after %s", async (_, answer) => {
    network.fault = async () => answer();
    const read = db.prepare("SELECT 1").first();
    await expect(read).rejects.toBeInstanceOf(WorldDatabaseUnavailableError);
    await expect(read).rejects.toMatchObject({ reason: "unreachable" });
    await expect(insert("a", "b").run()).rejects.toMatchObject({
      reason: "unknown",
    });
  });

  it("doesn't talk of a write when D1 fails a read", async () => {
    const error = { code: "UNKNOWN", message: "Ask again" };
    const headers = { "X-Wazoo-Connector": "1" };
    network.fault = async () =>
      Response.json({ error }, { status: 503, headers });
    const select = db.prepare("SELECT 1");
    const unreachable = { reason: "unreachable" };
    const mixed = db.batch([select, insert("a", "b")]);
    await Promise.all([
      expect(select.first()).rejects.toMatchObject(unreachable),
      expect(db.batch([select, select])).rejects.toMatchObject(unreachable),
      expect(mixed).rejects.toMatchObject({ reason: "unknown" }),
    ]);
  });

  it("stops reading an endless answer", async () => {
    let sent = 0;
    network.fault = async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            sent++;
            controller.enqueue(new Uint8Array(1_000_000));
          },
        }),
        { headers: { "X-Wazoo-Connector": "1" } },
      );
    await expect(db.prepare("SELECT 1").first()).rejects.toMatchObject({
      reason: "tooLarge",
    });
    expect(sent).toBeLessThan(20);
  });
});
