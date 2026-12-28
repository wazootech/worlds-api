import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ConnectorClient } from "@/lib/connector/client";
import { connectorDatabase } from "@/lib/connector/database";
import {
  CONNECTION,
  type Fault,
  useConnectorNetwork,
} from "./helpers/connector-network";

vi.setConfig({ testTimeout: 60_000 });
const network = useConnectorNetwork();
/** A new one doesn't know yet which queries have large results. */
const connect = () =>
  connectorDatabase(
    new ConnectorClient(async () => network.access, CONNECTION),
  );
const db = connect();

const ENGLISH = "Otters by the water. ";
const JAPANESE = "カワウソは水辺にいる。";
const ALL = "SELECT id, body FROM texts ORDER BY id";
const rowsOf = (text: string, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: String(i).padStart(5, "0"),
    body: text.repeat(40),
  }));

beforeAll(async () => {
  await db.prepare("CREATE TABLE texts (id TEXT, body TEXT)").run();
});
beforeEach(async () => {
  await db.prepare("DELETE FROM texts").run();
  network.sent = [];
});

async function store(rows: ReturnType<typeof rowsOf>) {
  const insert = db.prepare("INSERT INTO texts (id, body) VALUES (?, ?)");
  await db.batch(rows.map(({ id, body }) => insert.bind(id, body)));
  network.sent = [];
}

/** 1,000 bytes for each row as JSON, with its comma, less `spare` in all. */
function exactRows(kilobytes: number, spare: number) {
  const rows = rowsOf("", kilobytes);
  for (const row of rows) row.body = "x".repeat(985);
  rows[0].body = "x".repeat(985 - spare);
  return rows;
}

/** 300 KB, which cost more CPU than as much ASCII. */
const ACCENTS = rowsOf("é", 300).map((row) => ({
  ...row,
  body: "é".repeat(492),
}));
const overCpu = () => new Response("error code: 1102", { status: 503 });
const refused = () =>
  Response.json(
    { error: { code: "ROWS_WRITTEN_LIMIT", message: "" } },
    { status: 503, headers: { "X-Wazoo-Connector": "1" } },
  );
const isWrite = (request: Request) => request.url.endsWith("/v1/write");
/** An imitation of the CPU limit. Pages can be longer than 200 KB by one row. */
const limitCpu: Fault = async (send) => {
  const response = await send();
  const { byteLength } = await response.clone().arrayBuffer();
  return byteLength > 202_000 ? overCpu() : response;
};

// One look at the first rows, and one text. Or a write, a count, the pages and
// a write that deletes them, after both.
it.each([
  ["just under 500 KB", exactRows(500, 1), 2],
  ["just over 500 KB", exactRows(500, 0), 8],
  ["Japanese text of 670 KB", rowsOf(JAPANESE, 500), 9],
])("reads %s, in pages only when it is too long", async (_, rows, sent) => {
  await store(rows);
  const { results } = await connect().prepare(ALL).all();
  expect(results).toEqual(rows);
  expect(network.sent.length).toBe(sent);
});

it("reads pages at once when one text reaches the CPU limit", async () => {
  await store(ACCENTS);
  network.fault = limitCpu;
  const { results } = await connect().prepare(ALL).all();
  expect(results).toEqual(ACCENTS);
  // Not the same text again: the look, the text, a write, a count, 2 pages, a write.
  expect(network.sent.length).toBe(7);
});

it("reads 300 KB when the account can't write any more", async () => {
  await store(ACCENTS);
  network.fault = async (send, request) =>
    isWrite(request) ? refused() : send();
  const { results } = await connect().prepare(ALL).all();
  expect(results).toEqual(ACCENTS);
});

it("names the limit when it needs pages and can't write them", async () => {
  await store(ACCENTS);
  network.fault = async (send, request) =>
    isWrite(request) ? refused() : limitCpu(send, request);
  await expect(connect().prepare(ALL).all()).rejects.toMatchObject({
    message: expect.stringMatching(/used up its free rows written of today/),
  });
});

it("reads one moment, while someone else changes the rows", async () => {
  const rows = rowsOf(ENGLISH, 2_000);
  await store(rows);
  let reads = 0;
  network.fault = async (send, request) => {
    const isPage = (await request.clone().text()).includes("SELECT body");
    if (isPage && ++reads === 2) {
      await network.database.prepare("UPDATE texts SET body = 'new'").run();
    }
    return send();
  };
  const { results } = await connect().prepare(ALL).all();
  expect(results).toEqual(rows);
  expect(reads).toBe(9);
});
