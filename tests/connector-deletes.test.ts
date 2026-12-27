import { beforeAll, expect, it, vi } from "vitest";
import { ConnectorClient } from "@/lib/connector/client";
import { connectorDatabase } from "@/lib/connector/database";
import { CONNECTION, useConnectorNetwork } from "./helpers/connector-network";

vi.setConfig({ testTimeout: 60_000 });
const network = useConnectorNetwork();
const db = connectorDatabase(
  new ConnectorClient(async () => network.access, CONNECTION),
);
const STORED = 5_000;
const REMOVED = 60;

/** The tables of the engine, with the keys that find a fact by its ID. */
beforeAll(async () => {
  const { database } = network;
  const numbers = `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${STORED - 1})`;
  const setup = [
    "CREATE TABLE quads (quad_id TEXT, g TEXT NOT NULL, derived INTEGER NOT NULL, world_id TEXT NOT NULL, PRIMARY KEY (world_id, quad_id))",
    "CREATE INDEX idx_quads_world_graph ON quads(world_id, g, quad_id)",
    "CREATE TABLE chunks (chunk_id INTEGER PRIMARY KEY, quad_id TEXT NOT NULL, world_id TEXT NOT NULL)",
    "CREATE INDEX idx_chunks_quad_id ON chunks (quad_id)",
    `${numbers} INSERT INTO quads SELECT 'q' || i, '', 1, 'w' FROM n`,
    `${numbers} INSERT INTO chunks SELECT i, 'q' || i, 'w' FROM n`,
  ];
  await database.batch(setup.map((sql) => database.prepare(sql)));
});

it.each([
  ["quads", "quad_id IN"],
  ["quads", "derived = 1 AND quad_id IN"],
  ["chunks", "quad_id IN"],
])(
  "a large delete FROM %s WHERE %s reads only what it deletes",
  async (table, where) => {
    const count = () =>
      network.database
        .prepare(`SELECT count(*) AS n FROM ${table}`)
        .first<number>("n");
    const before = Number(await count());
    let read = 0;
    network.fault = async (send) => {
      const response = await send();
      const answer = (await response.clone().json()) as {
        results?: Array<{ meta: { rows_read: number } }>;
      };
      for (const { meta } of answer.results ?? []) read += meta.rows_read;
      return response;
    };
    const remove = db.prepare(
      `DELETE FROM ${table} WHERE ${where} (?) AND world_id = ?`,
    );
    // More statements than one request may have, so that they are sent as one.
    await db.batch(
      Array.from({ length: REMOVED }, (_, i) =>
        remove.bind(`q${STORED - before + i}`, "w"),
      ),
    );
    expect(before - Number(await count())).toBe(REMOVED);
    expect(read).toBeGreaterThan(0);
    expect(read).toBeLessThan(10 * REMOVED);
  },
);
