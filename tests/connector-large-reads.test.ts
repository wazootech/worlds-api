import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ConnectorClient } from "@/lib/connector/client";
import { connectorDatabase } from "@/lib/connector/database";
import { CONNECTION, useConnectorNetwork } from "./helpers/connector-network";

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

it.each([
  ["English", "one text", ENGLISH, 200, 2],
  ["English", "pages", ENGLISH, 500, 8],
  ["Japanese", "one text", JAPANESE, 140, 2],
  ["Japanese", "pages", JAPANESE, 500, 9],
])(
  "reads %s rows as %s, in small answers",
  async (_, __, text, count, sent) => {
    const rows = rowsOf(text, count);
    await store(rows);
    // An imitation of Workers Free: the real limit is of CPU time. Pages can be
    // longer than 200 KB by one row.
    network.fault = async (send) => {
      const response = await send();
      const size = (await response.clone().arrayBuffer()).byteLength;
      return size > 202_000
        ? new Response("error code: 1102", { status: 503 })
        : response;
    };
    const { results } = await connect().prepare(ALL).all();
    expect(results).toEqual(rows);
    expect(network.sent.length).toBe(sent);
  },
);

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
