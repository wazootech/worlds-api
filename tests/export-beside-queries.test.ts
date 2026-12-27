import { beforeEach, expect, it, vi } from "vitest";
import type { Env } from "@/env";
import type { FactStore } from "@/lib/fact-store";
import {
  addApiKey,
  addWorld,
  db,
  FakeVectorize,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";
import {
  connect,
  DATABASE_ID,
  openTestStore,
  other,
  placeWorld,
  useConnectedDatabase,
} from "./helpers/connected-database";
import { CONNECTION } from "./helpers/connector-network";
import { Gate } from "./helpers/gate";
import { createSqliteD1 } from "./helpers/sqlite-d1";

/** The account of WORLD_A uses the real driver and connector. */
const gates = new Map<string, Gate>();
const stores = new Map<string, FactStore>();
vi.mock("@/lib/fact-store/connected", () => ({
  openConnectedStore: (_: Env, id: string) => stores.get(id)!,
}));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
useCleanupHarness();
useConnectedDatabase();

/** More than two reads of an export. */
const FACTS = 12_000;
/** Longer than most: with this, a read is about 1 MB of text. */
const TEXT = "x".repeat(150);

beforeEach(async () => {
  const second = {
    db: createSqliteD1(),
    vectorize: new FakeVectorize(),
  } as unknown as FactStore;
  for (const [id, store] of [
    [DATABASE_ID, openTestStore(makeEnv(), DATABASE_ID)],
    ["cdb_2", second],
  ] as const) {
    const gate = new Gate();
    gates.set(id, gate);
    stores.set(id, { ...store, db: gate.wrap(store.db as never) as never });
  }
  connect();
  placeWorld(WORLD_A);
  await addApiKey("token-2", "ns-2", ["data:read", "data:write"]);
  await addWorld(WORLD_B, "ns-2");
  db.raw
    .prepare(
      "INSERT INTO connected_databases VALUES ('cdb_2', 'ns-2', 'connected', '', '')",
    )
    .run();
  const place = db.raw.prepare(
    "UPDATE worlds SET database_id = ?, storage_id = ? WHERE world_id = ?",
  );
  // The driver counts its memory under the ID of the storage.
  place.run(DATABASE_ID, CONNECTION, WORLD_A);
  place.run("cdb_2", "sto_2", WORLD_B);
  for (const [token, world] of [
    ["w-token", WORLD_A],
    ["token-2", WORLD_B],
  ]) {
    const body = JSON.stringify({ data: "<urn:a> <urn:p> 1 ." });
    const init = { method: "POST", body };
    const res = await http(makeEnv(), token, `/worlds/${world}/import`, init);
    expect(res.status).toBe(200);
  }
  await other
    .prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${FACTS})
       INSERT INTO quads (quad_id, s, s_type, p, o, o_type, g, g_type, world_id)
       SELECT printf('q%06d', i), 'urn:s' || i, 'NamedNode', 'urn:q', '${TEXT}' || i, 'Literal', '', 'DefaultGraph', '${WORLD_A}' FROM n`,
    )
    .run();
});

/** A query that has its slot and memory, and waits until the gate opens. */
async function startQuery(id: string, token: string, world: string) {
  const gate = gates.get(id)!;
  gate.close();
  const response = http(
    makeEnv({ SPARQL_TIMEOUT_MS: "50000" }),
    token,
    `/worlds/${world}/sparql`,
    {
      method: "POST",
      body: JSON.stringify({ query: "ASK { <urn:a> <urn:p> 1 }" }),
    },
  );
  await gate.arrived(1);
  return async () => {
    gate.open();
    expect((await response).status).toBe(200);
  };
}

it("exports a world while its account and another one run a query", async () => {
  const finishFirst = await startQuery(DATABASE_ID, "w-token", WORLD_A);
  const finishSecond = await startQuery("cdb_2", "token-2", WORLD_B);
  // The export reads past the gate, which holds only the query.
  const store = stores.get(DATABASE_ID)!;
  stores.set(DATABASE_ID, openTestStore(makeEnv(), DATABASE_ID));
  const path = `/worlds/${WORLD_A}/export?format=application/n-quads`;
  const res = await http(makeEnv(), "w-token", path);
  const text = await res.text();
  stores.set(DATABASE_ID, store);
  await finishFirst();
  await finishSecond();
  expect(res.status).toBe(200);
  expect(text).not.toContain("incomplete");
  expect(text.trim().split("\n")).toHaveLength(FACTS + 1);
});
