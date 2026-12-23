import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ConnectorClient } from "@/lib/connector/client";
import { connectorDatabase } from "@/lib/connector/database";
import {
  claim,
  CONNECTION,
  loseAnswers,
  useConnectorNetwork,
} from "./helpers/connector-network";

vi.setConfig({ testTimeout: 60_000 });
const network = useConnectorNetwork();
const db = connectorDatabase(
  new ConnectorClient(async () => network.access, CONNECTION),
);

const insert = (id: string, body = "some text") =>
  db.prepare("INSERT INTO quads (id, body) VALUES (?, ?)").bind(id, body);
const many = (count: number, body?: string, name = "q") =>
  Array.from({ length: count }, (_, i) => insert(`${name}${i}`, body));
const count = () =>
  network.database.prepare("SELECT count(*) AS n FROM quads").first("n");

beforeAll(async () => {
  await db.batch([
    db.prepare("CREATE TABLE quads (id TEXT PRIMARY KEY, body TEXT NOT NULL)"),
  ]);
});
beforeEach(async () => {
  await network.database.prepare("DELETE FROM quads").run();
});

describe("a database in place of ours", () => {
  const READS: Array<[string, string]> = [
    ["of no rows", "SELECT id FROM quads WHERE id = 'nothing'"],
    ["of a few rows", "SELECT id FROM quads LIMIT 5"],
    ["of many rows", "SELECT id, body FROM quads"],
    ["of pages", "SELECT id, body FROM quads"],
  ];
  const CASES: Array<[string, string, () => Promise<unknown>]> = [
    [
      "a new one",
      "lost",
      () => network.database.prepare("DROP TABLE wazoo_connection").run(),
    ],
    [
      "one without an ID",
      "mismatch",
      () => network.database.prepare("DELETE FROM wazoo_connection").run(),
    ],
    [
      "one of another connection",
      "mismatch",
      () => claim(network.database, "con_other"),
    ],
  ];
  afterEach(() => claim(network.database));

  it.each(CASES)("refuses to write into %s", async (_, reason, replace) => {
    await db.batch(many(3));
    await replace();
    const more = (n: number) => many(n, "", "m");
    for (const write of [more(1), more(500)]) {
      await expect(db.batch(write)).rejects.toMatchObject({ reason });
    }
    await expect(insert("one", "").run()).rejects.toMatchObject({ reason });
    // It is sure that nothing was written, also after a try without an answer.
    network.fault = loseAnswers(1);
    await expect(db.batch(more(2))).rejects.toMatchObject({ reason });
    expect(await count()).toBe(3);
  });

  it.each(CASES)("never reads %s", async (_, reason, replace) => {
    for (const [name, sql] of READS) {
      await claim(network.database);
      await network.database.prepare("DELETE FROM quads").run();
      const pages = name === "of pages";
      await db.batch(many(300, "x".repeat(pages ? 3_000 : 10)));
      const query = db.prepare(sql);
      // So that it knows the size of the result, and doesn't look first.
      await query.all();
      await replace();
      await expect(query.all(), name).rejects.toMatchObject({ reason });
      await expect(db.batch([query]), name).rejects.toMatchObject({ reason });
    }
  });

  it("costs no request", async () => {
    network.sent = [];
    await db.prepare("SELECT 1").all();
    await db.batch(many(2));
    expect(network.sent).toEqual(["POST /v1/read", "POST /v1/write"]);
  });
});
