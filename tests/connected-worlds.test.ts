import { SHAPES_GRAPH } from "@wazootech/worlds-sdk/shacl";
import { beforeEach, expect, it, vi } from "vitest";
import { setCredential, setWorldState } from "@/lib/embeddings/store";
import { runPurgeSweep } from "@/lib/purge";
import { clearSdkCache, clearSdkCacheForWorld } from "@/lib/world-db";
import {
  addWorld,
  db,
  http,
  importTurtle,
  KEPT,
  makeEnv,
  MODEL,
  REMOVED,
  SECRET_KEY,
  sparql,
  useCleanupHarness,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";
import {
  asked,
  connect,
  interruption,
  openTestStore,
  other,
  outage,
  placeWorld,
  rowsIn,
  useConnectedDatabase,
} from "./helpers/connected-database";

vi.mock("@/lib/fact-store/connected", () => ({
  openConnectedStore: (env: any, id: string) => openTestStore(env, id),
}));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
useCleanupHarness();
useConnectedDatabase();

/** WORLD_A is in ours, WORLD_B in the connected database of the namespace. */
beforeEach(async () => {
  db.raw.exec("DELETE FROM world_storage");
  connect();
  await addWorld(WORLD_B, "ns-1");
  placeWorld(WORLD_B);
});

const count = async (worldId: string) => {
  const res = await sparql(makeEnv(), worldId, "SELECT ?s { ?s ?p ?o }");
  expect(res.status).toBe(200);
  return ((await res.json()) as any).results.bindings.length;
};
const errorOf = async (res: Response) => {
  const { error } = (await res.json()) as any;
  return [res.status, error.code, error.retryable];
};
const deleteExpired = (worldId: string) =>
  db.raw.exec(
    `UPDATE worlds SET state = 'deleted', purge_status = 'pending', expire_time = '2020-01-01' WHERE world_id = '${worldId}'`,
  );
const purgeStatus = (worldId: string) =>
  db.raw
    .prepare("SELECT purge_status AS s FROM worlds WHERE world_id = ?")
    .get(worldId);

it("neither reads nor changes a world through the other database", async () => {
  const env = makeEnv();
  await importTurtle(env, WORLD_A, KEPT);
  await importTurtle(env, WORLD_B, REMOVED, KEPT);
  // Facts with the other world's ID in the wrong database, as a trap.
  const copy =
    "INSERT INTO quads (quad_id, s, s_type, p, o, o_type, g, g_type, world_id) VALUES ('trap', 's', 'NamedNode', 'p', 'o', 'NamedNode', '', 'DefaultGraph', ?)";
  await db.prepare(copy).bind(WORLD_B).run();
  await other.prepare(copy).bind(WORLD_A).run();
  expect([await count(WORLD_A), await count(WORLD_B)]).toEqual([1, 2]);

  const clear = "DELETE WHERE { ?s ?p ?o }";
  for (const world of [WORLD_A, WORLD_B]) {
    expect((await sparql(env, world, clear)).status).toBe(200);
    expect(await count(world)).toBe(0);
  }
  deleteExpired(WORLD_A);
  deleteExpired(WORLD_B);
  expect(await runPurgeSweep(env)).toEqual({ purged: 2, failed: 0 });
  const ours = db as unknown as typeof other;
  expect(await rowsIn(ours, "quads", WORLD_B)).toBe(1);
  expect(await rowsIn(other, "quads", WORLD_A)).toBe(1);
});

it("checks the setup of each database once, also when ours is ready", async () => {
  const firstAsked = async (worldId: string, text: string) => {
    asked.length = 0;
    clearSdkCacheForWorld(worldId);
    expect((await importTurtle(makeEnv(), worldId, text)).status).toBe(200);
    return asked[0];
  };
  const setup = /worlds_data_plane_/;
  expect(await firstAsked(WORLD_A, KEPT)).toBeUndefined();
  // With our key, it would start with the facts and be set up on failure.
  expect(await firstAsked(WORLD_B, KEPT)).toMatch(setup);
  expect(await firstAsked(WORLD_B, REMOVED)).not.toMatch(setup);
});

it("fails clearly when the database is unreachable or disconnected", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await importTurtle(makeEnv(), WORLD_B, KEPT);
  const requests = [
    () => importTurtle(makeEnv(), WORLD_B, REMOVED),
    () => sparql(makeEnv(), WORLD_B, "ASK { ?s ?p ?o }"),
    ...["search", "reindex", "export"].map((route) => () => {
      const post = { method: "POST", body: JSON.stringify({ query: "x" }) };
      const init = route === "export" ? {} : post;
      return http(makeEnv(), "w-token", `/worlds/${WORLD_B}/${route}`, init);
    }),
  ];
  outage.on = true;
  for (const request of requests) {
    expect(await errorOf(await request())).toEqual([
      503,
      "SERVICE_UNAVAILABLE",
      true,
    ]);
  }
  outage.on = false;
  connect("ns-1", "disconnected");
  for (const request of requests) {
    expect(await errorOf(await request())).toEqual([
      503,
      "SERVICE_UNAVAILABLE",
      false,
    ]);
  }
  connect();
  expect(await count(WORLD_B)).toBe(1);
  const ours = db.raw.prepare("SELECT name FROM sqlite_master").all();
  expect(ours).not.toContainEqual({ name: "quads" });
});

it("refuses an MCP write when the world changes just before it", async () => {
  const shapes = `PREFIX sh: <http://www.w3.org/ns/shacl#> INSERT DATA {
    GRAPH <${SHAPES_GRAPH}> {
      <urn:Shape> a sh:NodeShape ; sh:targetSubjectsOf <urn:age> ;
        sh:property <urn:Age> . <urn:Age> sh:path <urn:age> ; sh:maxCount 0 } }`;
  expect((await sparql(makeEnv(), WORLD_B, shapes)).status).toBe(200);
  const call = (path: string, body: unknown = {}, method = "POST") =>
    http(makeEnv(), "w-token", `/worlds/${WORLD_B}${path}`, {
      method,
      body: JSON.stringify(body),
    });
  expect((await call("", { shacl: false }, "PATCH")).status).toBe(200);
  const before = await rowsIn(other, "quads", WORLD_B);
  const change = {
    kind: "update",
    subject: "urn:a",
    predicate: "urn:age",
    object: "1",
  };
  const suspend = `/worlds/${WORLD_B}/suspend`;
  const interruptions = [
    () => call("", { shacl: true }, "PATCH"),
    () => http(makeEnv(), "admin-key", suspend, { method: "POST" }),
  ];
  for (const interrupt of interruptions) {
    expect((await call("", { shacl: false }, "PATCH")).status).toBe(200);
    const preview = await call("/mcp", { change });
    const { revision } = (await preview.json()) as any;
    let interrupted = 0;
    interruption.run = async () => {
      interrupted = (await interrupt()).status;
    };
    const res = await call("/mcp", { change, revision });
    expect([interrupted, res.status]).toEqual([200, 409]);
    expect(await rowsIn(other, "quads", WORLD_B)).toBe(before);
  }
});

it("suspends a world while its database is down", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  outage.on = true;
  const path = `/worlds/${WORLD_B}/suspend`;
  const res = await http(makeEnv(), "admin-key", path, { method: "POST" });
  expect(res.status).toBe(200);
});

it("does not hide an outage behind a smaller search result", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await setCredential(makeEnv(), "ns-1", "openai", SECRET_KEY);
  await setWorldState(makeEnv(), WORLD_B, "ready", MODEL);
  expect((await importTurtle(makeEnv(), WORLD_B, KEPT)).status).toBe(200);
  const search = () =>
    http(makeEnv(), "w-token", `/worlds/${WORLD_B}/search`, {
      method: "POST",
      body: JSON.stringify({ query: "Penguins" }),
    });
  asked.length = 0;
  expect(((await (await search()).json()) as any).mode).toBe("hybrid");
  expect(asked.filter((sql) => / MATCH /.test(sql))).toHaveLength(1);
  // The read by keyword, then those that check what the vectors found.
  for (const sql of [/ MATCH /, /^(?![^]* MATCH )/]) {
    outage.sql = sql;
    expect(await errorOf(await search())).toEqual([
      503,
      "SERVICE_UNAVAILABLE",
      true,
    ]);
    outage.sql = undefined;
    expect((await search()).status).toBe(200);
  }
});

it("never opens the database of another account", async () => {
  expect((await importTurtle(makeEnv(), WORLD_B, KEPT)).status).toBe(200);
  // WORLD_B still names the database, by a mistake made by hand.
  db.raw.exec("UPDATE connected_databases SET namespace = 'ns-2'");
  asked.length = 0;
  for (const request of [
    () => importTurtle(makeEnv(), WORLD_B, REMOVED),
    () => sparql(makeEnv(), WORLD_B, "ASK { ?s ?p ?o }"),
  ]) {
    expect(await errorOf(await request())).toEqual([
      503,
      "SERVICE_UNAVAILABLE",
      false,
    ]);
  }
  deleteExpired(WORLD_B);
  expect(await runPurgeSweep(makeEnv())).toEqual({ purged: 0, failed: 0 });
  expect(asked).toEqual([]);
});

it("limits only what is stored in our database", async () => {
  const env = makeEnv({
    WORLD_STORAGE_LIMIT_BYTES: "10",
    NAMESPACE_DAILY_ROW_WRITE_BUDGET: "1",
  });
  expect((await importTurtle(env, WORLD_A, KEPT)).status).toBe(413);
  expect((await importTurtle(env, WORLD_B, KEPT)).status).toBe(200);
  expect((await importTurtle(env, WORLD_B, REMOVED)).status).toBe(200);
  // A world elsewhere takes no room from those in ours.
  clearSdkCache(); // it holds the limits of its environment
  expect((await importTurtle(makeEnv(), WORLD_A, KEPT)).status).toBe(200);
});

it("creates worlds where the account's connection says, or not at all", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  db.raw.exec("DELETE FROM worlds");
  const call = (path: string, init = {}) =>
    http(makeEnv(), "w-token", path, init);
  const create = () => call("/worlds", { method: "POST", body: "{}" });
  const created = async (state: string) => {
    connect("ns-1", state);
    const res = await create();
    expect(res.status).toBe(201);
    return (await res.json()) as any;
  };
  const ours = await created("pending");
  const theirs = await created("connected");
  const later = await created("disconnected");
  expect([
    ours.storageLocation,
    theirs.storageLocation,
    later.storageLocation,
  ]).toEqual(["WAZOO", "CLOUDFLARE", "WAZOO"]);

  connect("ns-1", "lost");
  expect(await errorOf(await create())).toEqual([
    503,
    "SERVICE_UNAVAILABLE",
    false,
  ]);
  connect();
  outage.on = true;
  expect(await errorOf(await create())).toEqual([
    503,
    "SERVICE_UNAVAILABLE",
    true,
  ]);

  // None is left of the refused ones, and none of the others has moved.
  const { worlds } = (await (await call("/worlds")).json()) as any;
  const places = worlds.map((w: any) => [w.id, w.storageLocation]);
  expect(new Map(places)).toEqual(
    new Map([ours, theirs, later].map((w) => [w.id, w.storageLocation])),
  );
});

it("purges ours while the other database is down, and the rest later", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await importTurtle(makeEnv(), WORLD_A, KEPT);
  await importTurtle(makeEnv(), WORLD_B, KEPT);
  deleteExpired(WORLD_A);
  deleteExpired(WORLD_B);
  outage.on = true;
  expect(await runPurgeSweep(makeEnv())).toEqual({ purged: 1, failed: 1 });
  outage.on = false;
  expect(purgeStatus(WORLD_B)).toEqual({ s: "pending" });
  expect(await rowsIn(other, "quads", WORLD_B)).toBe(1);
  expect(await runPurgeSweep(makeEnv())).toEqual({ purged: 1, failed: 0 });
  expect(await rowsIn(other, "quads", WORLD_B)).toBe(0);
});

it("purges only our side when the account is disconnected", async () => {
  await importTurtle(makeEnv(), WORLD_B, KEPT);
  deleteExpired(WORLD_B);
  connect("ns-1", "disconnected");
  asked.length = 0;
  expect(await runPurgeSweep(makeEnv())).toEqual({ purged: 1, failed: 0 });
  expect(purgeStatus(WORLD_B)).toEqual({ s: "purged" });
  expect(asked).toEqual([]);
  expect(await rowsIn(other, "quads", WORLD_B)).toBe(1);
});

it("says what makes a query read less, but only for a query", async () => {
  await importTurtle(makeEnv(), WORLD_B, KEPT);
  Object.assign(outage, { sql: /FROM quads/, reason: "tooLarge" });
  const told = async (res: Response) => {
    const { error } = (await res.json()) as any;
    expect([res.status, error.code, error.retryable]).toEqual([
      503,
      "SERVICE_UNAVAILABLE",
      false,
    ]);
    return error.message;
  };
  const advice = /LIMIT and FILTER don't help.*subject or the exact object/;
  for (const query of [
    "SELECT ?s { ?s ?p ?o } LIMIT 1",
    'INSERT { ?s <urn:p> "x" } WHERE { ?s ?p ?o }',
  ]) {
    expect(await told(await sparql(makeEnv(), WORLD_B, query))).toMatch(advice);
  }
  const path = `/worlds/${WORLD_B}/export`;
  expect(await told(await http(makeEnv(), "w-token", path))).not.toMatch(
    advice,
  );
});
