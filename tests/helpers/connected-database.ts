import { beforeAll, beforeEach } from "vitest";
import type { Env } from "@/env";
import type { FactsDatabase, FactStore } from "@/lib/fact-store/types";
import { WorldDatabaseUnavailableError } from "@/lib/fact-store/unavailable";
import { ConnectorClient } from "@/lib/connector/client";
import { connectorDatabase } from "@/lib/connector/database";
import { db, FakeVectorize } from "./byok-cleanup-harness";
import { CONNECTION, useConnectorNetwork } from "./connector-network";

/**
 * A second database, as in the Cloudflare account of a user: a real local D1
 * behind the real connector, next to the harness's `db`, which stands for ours.
 * Test files mock `@/lib/fact-store/connected` with openTestStore, which uses
 * the real driver, but not our stored keys. `other` is the database itself.
 */
export const DATABASE_ID = "cdb_1";
export let other: Env["DB"];
export let otherVectors: FakeVectorize;
type Reason = ConstructorParameters<typeof WorldDatabaseUnavailableError>[0];
/** Makes every use of the second database fail, or only reads whose SQL matches. */
export const outage: { on: boolean; sql?: RegExp; reason?: Reason } = {
  on: false,
};
let facts: FactsDatabase;
let store: FactStore | undefined;
/** The SQL that the second database was asked to run. */
export const asked: string[] = [];
/** Runs once, just before the next batch of the second database. */
export const interruption: { run?: () => Promise<unknown> } = {};

export function openTestStore(_env: Env, id: string): FactStore {
  if (id !== DATABASE_ID) throw new Error(`no database ${id}`);
  // One object for the database, as the real driver must return.
  store ??= {
    db: {
      prepare: (sql: string) => {
        asked.push(sql);
        if (outage.sql?.test(sql)) {
          const lost = {
            bind: () => lost,
            all: () =>
              Promise.reject(
                new WorldDatabaseUnavailableError(
                  outage.reason ?? "unreachable",
                ),
              ),
          };
          return lost;
        }
        return facts.prepare(sql);
      },
      batch: async (list: never[]) => {
        const { run } = interruption;
        interruption.run = undefined;
        await run?.();
        return facts.batch(list);
      },
    } as unknown as FactsDatabase,
    vectorize: otherVectors as unknown as FactStore["vectorize"],
  };
  return store;
}

/** Connects the namespace's database, or changes its state. */
export function connect(namespace = "ns-1", state = "connected") {
  db.raw
    .prepare(
      `INSERT INTO connected_databases VALUES (?, ?, ?, '', '')
       ON CONFLICT (database_id) DO UPDATE SET state = excluded.state`,
    )
    .run(DATABASE_ID, namespace, state);
}

export function placeWorld(worldId: string) {
  db.raw
    .prepare("UPDATE worlds SET database_id = ? WHERE world_id = ?")
    .run(DATABASE_ID, worldId);
}

/** Rows of a facts table that belong to a world. */
export async function rowsIn(
  database: Pick<Env["DB"], "prepare">,
  table: string,
  worldId: string,
): Promise<number> {
  const statement = database.prepare(
    `SELECT COUNT(*) AS n FROM ${table} WHERE world_id = ?`,
  );
  return Number((await statement.bind(worldId).first<{ n: number }>())?.n);
}

/** SQL on a table that holds facts, which our database must never see. */
export const FACTS_SQL =
  /\b(FROM|INTO|UPDATE|JOIN|ON|EXISTS)\s+(quads|chunks|chunks_fts|provenance|world_versions)\b/;

/** Call it after useCleanupHarness, whose hooks must run first. Returns the network. */
export function useConnectedDatabase() {
  const network = useConnectorNetwork();
  beforeAll(() => {
    other = network.database;
    facts = connectorDatabase(
      new ConnectorClient(async () => network.access, CONNECTION),
    );
  });
  beforeEach(async () => {
    outage.on = false;
    outage.sql = outage.reason = undefined;
    store = undefined;
    asked.length = 0;
    interruption.run = undefined;
    network.fault = async (send) => {
      if (outage.on) throw new TypeError("no connection");
      return send();
    };
    otherVectors = new FakeVectorize();
    db.raw.exec("DELETE FROM connected_databases");
    const { results } = await other
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('chunks_fts', 'chunks', 'quads', 'provenance', 'world_versions', 'worlds_data_plane_schema') ORDER BY name = 'chunks_fts' DESC",
      )
      .all<{ name: string }>();
    for (const { name } of results) {
      await other.prepare(`DROP TABLE ${name}`).run();
    }
  });
  return network;
}
