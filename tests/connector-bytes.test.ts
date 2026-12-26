import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ConnectorClient } from "@/lib/connector/client";
import { connectorDatabase } from "@/lib/connector/database";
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

/** What an import stores for each fact, with a vector of 1,536 numbers. */
const facts = (count: number, hasVector = true) => {
  const numbers = Array.from({ length: count }, (_, i) => i);
  return [
    ...numbers.map((i) =>
      db.prepare("INSERT INTO facts (id) VALUES (?)").bind(`f${i}`),
    ),
    ...numbers.map((i) =>
      db
        .prepare("INSERT INTO texts (id, body, vector) VALUES (?, ?, ?)")
        .bind(`f${i}`, "text", hasVector ? vector(i) : null),
    ),
  ];
};
const vector = (i: number) => new Float32Array(1_536).fill(i / 7);
const stored = async (sql: string) =>
  (await network.database.prepare(sql).all()).results;
const inOrder = "SELECT id, hex(vector) AS v FROM texts ORDER BY rowid";
const countAll = `SELECT (SELECT count(*) FROM facts) AS facts,
  (SELECT count(*) FROM texts) AS texts,
  (SELECT count(*) FROM wazoo_pieces) AS pieces`;

beforeAll(async () => {
  await db.batch([
    db.prepare("CREATE TABLE facts (id TEXT PRIMARY KEY)"),
    db.prepare("CREATE TABLE texts (id TEXT NOT NULL, body TEXT, vector BLOB)"),
  ]);
});
beforeEach(async () => {
  for (const table of ["facts", "texts", "wazoo_pieces"]) {
    await network.database.prepare(`DELETE FROM ${table}`).run();
  }
  network.sent = [];
  network.ids = [];
});

it.each([3, 5, 10, 25])(
  "stores %i vectors though the connector can't decode so many",
  async (count) => {
    // An imitation of Workers Free: the real limit is of CPU time.
    network.fault = async (send, request) => {
      const body = await request.clone().text();
      const encoded = body.match(/"base64":"[^"]*"/g)?.join("").length ?? 0;
      return encoded > 20_000
        ? new Response("error code: 1102", { status: 503 })
        : send();
    };
    await db.batch(facts(count));
    expect(await stored(inOrder)).toEqual(
      Array.from({ length: count }, (_, i) => ({
        id: `f${i}`,
        v: Buffer.from(vector(i).buffer).toString("hex").toUpperCase(),
      })),
    );
    expect(await stored(countAll)).toEqual([
      { facts: count, texts: count, pieces: 0 },
    ]);
  },
);

it("sends two vectors, or text without any, in one request", async () => {
  await db.batch(facts(2));
  await db.batch(facts(25, false).slice(2));
  const long = db.prepare("INSERT INTO texts (id, body) VALUES ('long', ?)");
  await long.bind("x".repeat(90_000)).run();
  expect(network.sent).toEqual(Array(3).fill("POST /v1/write"));
});

it("stores all vectors or none", async () => {
  const bad = db.prepare("INSERT INTO texts (id) VALUES (?)").bind(null);
  await expect(db.batch([...facts(10), bad])).rejects.toThrow(
    "NOT NULL constraint failed: texts.id",
  );
  expect(await stored(countAll)).toMatchObject([{ facts: 0, texts: 0 }]);
});

it("stores vectors once when answers are lost", async () => {
  network.fault = loseAnswers(2, /write|transfers/);
  await db.batch(facts(10));
  network.fault = loseAnswers(1, /write/);
  await db.batch(facts(20).slice(30));
  // `texts` has no key, so a second write would add rows.
  expect(await stored(countAll)).toEqual([{ facts: 10, texts: 20, pieces: 0 }]);
  const writes = network.ids.filter((_, i) => /write/.test(network.sent[i]));
  expect(new Set(writes).size).toBe(2);
  expect(writes.length).toBeGreaterThan(2);
});

it("says that a piece without a clear answer wrote nothing", async () => {
  const failing = { method: "PUT", limit: "" };
  network.fault = async (send, request) => {
    if (request.method !== failing.method) return send();
    const error = {
      code: "UNKNOWN",
      message: "Ask again",
      limit: failing.limit,
    };
    const headers = { "X-Wazoo-Connector": "1" };
    return Response.json({ error }, { status: 503, headers });
  };
  await expect(db.batch(facts(10))).rejects.toMatchObject({
    reason: "unreachable",
    cause: { code: "UNREACHABLE", cause: { code: "UNKNOWN" } },
  });
  const limit = (failing.limit = "ROWS_WRITTEN_LIMIT");
  await expect(db.batch(facts(10))).rejects.toMatchObject({
    reason: "limit",
    cause: { limit },
  });
  expect(network.sent).not.toContain("POST /v1/write");
  // The write that uses the pieces can have happened.
  failing.method = "POST";
  await expect(db.batch(facts(10))).rejects.toMatchObject({
    reason: "unknown",
    cause: { limit },
  });
});

it("says that nothing was written when a piece can't be sent", async () => {
  network.fault = async (send, { method }) =>
    method === "PUT"
      ? new Response("error code: 1102", { status: 503 })
      : send();
  await expect(db.batch(facts(10))).rejects.toMatchObject({
    reason: "unreachable",
  });
  expect(network.sent).not.toContain("POST /v1/write");
  expect(await stored(countAll)).toEqual([{ facts: 0, texts: 0, pieces: 0 }]);
});
