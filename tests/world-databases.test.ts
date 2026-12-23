import { SHAPES_GRAPH } from "@wazootech/worlds-sdk/shacl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getWorldState,
  setCredential,
  setWorldState,
} from "@/lib/embeddings/store";
import { deleteWorldData, purgeBudget } from "@/lib/purge-data";
import { runPurgeSweep } from "@/lib/purge";
import {
  db,
  deleteQuokka,
  fetchMock,
  http,
  importTurtle,
  KEPT,
  makeEnv,
  MODEL,
  REMOVED,
  search,
  SECRET_KEY,
  seedReadyWorld,
  sparql,
  useCleanupHarness,
  vectorize,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import {
  connect,
  FACTS_SQL,
  openTestStore,
  other,
  otherVectors,
  placeWorld,
  rowsIn,
  useConnectedDatabase,
} from "./helpers/connected-database";
import { readJson, type ErrorBody } from "./helpers/json";

vi.mock("@/lib/fact-store/connected", () => ({
  openConnectedStore: (env: any, id: string) => openTestStore(env, id),
}));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
useCleanupHarness();
useConnectedDatabase();

const post = (path: string, body: unknown = {}, method = "POST") =>
  http(makeEnv(), "w-token", `/worlds/${WORLD_A}${path}`, {
    method,
    ...(method !== "GET" && { body: JSON.stringify(body) }),
  });
const ok = async (response: Response | Promise<Response>) => {
  const res = await response;
  expect(res.status, await res.clone().text()).toBeLessThan(300);
  return res.status === 204 ? undefined : ((await res.json()) as any);
};
const enable = (table: string) =>
  db.raw.exec(
    `INSERT OR REPLACE INTO ${table} (world_id, enabled, update_time) VALUES ('${WORLD_A}', 1, '')`,
  );

describe.each(["our database", "a connected database"])("in %s", (place) => {
  const connected = place !== "our database";
  const store = () => (connected ? other : (db as unknown as typeof other));
  const elsewhere = () => (connected ? vectorize : otherVectors);
  const here = () => (connected ? otherVectors : vectorize);
  let prepared: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    for (const table of ["world_provenance", "world_inference"]) {
      db.raw.exec(`DELETE FROM ${table}`);
    }
    if (connected) {
      connect();
      placeWorld(WORLD_A);
    }
    prepared = vi.spyOn(db, "prepare");
    return () => {
      const facts = prepared.mock.calls.filter(([sql]: any[]) =>
        FACTS_SQL.test(sql as string),
      );
      if (connected) expect(facts).toEqual([]);
      expect(elsewhere().store.size).toBe(0);
    };
  });

  it("imports, queries, updates and exports", async () => {
    await ok(importTurtle(makeEnv(), WORLD_A, REMOVED, KEPT));
    expect(await rowsIn(store(), "quads", WORLD_A)).toBe(2);
    await ok(sparql(makeEnv(), WORLD_A, 'INSERT DATA { <urn:x> <urn:p> "1" }'));
    const found = await ok(
      sparql(makeEnv(), WORLD_A, "SELECT ?s { ?s ?p ?o }"),
    );
    expect(found.results.bindings).toHaveLength(3);
    await ok(deleteQuokka(makeEnv(), WORLD_A));
    const { quads } = await ok(post("/export", undefined, "GET"));
    expect(quads).toHaveLength(2);
  });

  it("searches by meaning and by keyword, and forgets deleted text", async () => {
    const env = makeEnv();
    await seedVectors(env);
    expect(here().store.size).toBe(2);
    const { results, mode } = await search(env, WORLD_A, "quokka bamboo");
    expect(mode).toBe("hybrid");
    expect(results[0]!.content).toBe(REMOVED);
    await ok(deleteQuokka(env, WORLD_A));
    expect(here().texts(WORLD_A)).toEqual([KEPT]);
    expect(await rowsIn(store(), "chunks", WORLD_A)).toBe(1);
  });

  it("exports vectors with their facts", async () => {
    await seedVectors(makeEnv());
    const path = "/export?format=application%2Fn-quads&vectors=true";
    const res = await post(path, undefined, "GET");
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const vectors = text.split("\n").filter((line) => line.startsWith("#"));
    expect(vectors).toHaveLength(2);
    // A text without a vector is noticed where the world is.
    await store().prepare("UPDATE chunks SET vector = NULL").run();
    expect((await post(path, undefined, "GET")).status).toBe(400);
  });

  it("imports vectors with their facts, into a world without text", async () => {
    await seedVectors(makeEnv());
    const path = "/export?format=application%2Fn-quads&vectors=true";
    const data = await (await post(path, undefined, "GET")).text();
    const body = { data, contentType: "application/n-quads", vectors: true };
    const forget = () => db.raw.exec("DELETE FROM world_embedding_state");
    fetchMock.mockClear();

    forget();
    const refused = await post("/import", body);
    expect(refused.status).toBe(400);
    expect((await readJson<ErrorBody>(refused)).error.message).toContain(
      "The world has text without usable vectors",
    );

    // A delete removes vectors only from a world with a state.
    await setWorldState(makeEnv(), WORLD_A, "ready", MODEL);
    await ok(sparql(makeEnv(), WORLD_A, "DELETE WHERE { ?s ?p ?o }"));
    expect(here().store.size).toBe(0);
    forget();
    const state = async () => (await getWorldState(makeEnv(), WORLD_A))?.state;
    const bare = data.replace(/^#.*\n/gm, "");
    expect((await post("/import", { ...body, data: bare })).status).toBe(400);
    expect(await state()).toBeUndefined();
    await ok(post("/import", body));
    expect(here().texts(WORLD_A).sort()).toEqual([KEPT, REMOVED].sort());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await state()).toBe("ready");
  });

  it("falls back to a plain query on the same database", async () => {
    await ok(importTurtle(makeEnv(), WORLD_A, KEPT));
    await search(makeEnv(), WORLD_A, "Penguins"); // opens the database
    await store().prepare("DROP TABLE chunks_fts").run();
    // The engine would create a missing index again, but can't search this one.
    await store().prepare("CREATE TABLE chunks_fts (fts_value TEXT)").run();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { results, mode } = await search(makeEnv(), WORLD_A, "Penguins");
    expect([mode, results.map((r) => r.content)]).toEqual(["fallback", [KEPT]]);
  });

  it("reindexes", async () => {
    const env = makeEnv();
    await seedVectors(env);
    here().store.clear();
    const report = await ok(post("/reindex"));
    expect(report).toMatchObject({ status: "completed", chunkRowCount: 2 });
    expect(here().store.size).toBe(2);
  });

  it("keeps provenance, with the name of the key from ours", async () => {
    enable("world_provenance");
    db.raw.exec("UPDATE api_keys SET name = 'Writer'");
    await ok(importTurtle(makeEnv(), WORLD_A, KEPT));
    const { records } = await ok(
      post("/provenance", { subject: `urn:s:${WORLD_A}:0` }),
    );
    expect(records).toMatchObject([{ object: KEPT, writerName: "Writer" }]);
    expect(await rowsIn(store(), "provenance", WORLD_A)).toBe(1);
  });

  it("infers facts for data it already holds", async () => {
    const sub = "<http://www.w3.org/2000/01/rdf-schema#subClassOf>";
    const facts = `INSERT DATA { <urn:Cat> ${sub} <urn:Animal> . <urn:tom> a <urn:Cat> }`;
    await ok(sparql(makeEnv(), WORLD_A, facts));
    enable("world_inference");
    await store()
      .prepare(
        "ALTER TABLE quads ADD COLUMN derived INTEGER NOT NULL DEFAULT 0",
      )
      .run()
      .catch(() => {}); // the engine's tables have it by now
    const report = await ok(post("/infer"));
    expect(report.derivedWritten).toBeGreaterThan(0);
    const { boolean } = await ok(
      sparql(makeEnv(), WORLD_A, "ASK { <urn:tom> a <urn:Animal> }"),
    );
    expect(boolean).toBe(true);
  });

  it("refuses facts that break the world's shapes", async () => {
    const shapes = `PREFIX sh: <http://www.w3.org/ns/shacl#> INSERT DATA {
      GRAPH <${SHAPES_GRAPH}> {
        <urn:Shape> a sh:NodeShape ; sh:targetSubjectsOf <urn:age> ;
          sh:property <urn:Age> . <urn:Age> sh:path <urn:age> ; sh:maxCount 1 } }`;
    await ok(sparql(makeEnv(), WORLD_A, shapes));
    const res = await post("/import", { data: '<urn:a> <urn:age> "1", "2" .' });
    expect(res.status).toBe(422);
  });

  it("previews, commits and drops through MCP, and notices other writes", async () => {
    const change = {
      kind: "update",
      subject: "urn:a",
      predicate: "urn:p",
      object: "one",
    };
    const first = await ok(post("/mcp", { change }));
    expect(first.added).toHaveLength(1);
    await ok(importTurtle(makeEnv(), WORLD_A, KEPT));
    const { revision } = first;
    expect((await post("/mcp", { change, revision })).status).toBe(409);
    const next = await ok(post("/mcp", { change }));
    await ok(post("/mcp", { change, revision: next.revision }));
    expect(await rowsIn(store(), "quads", WORLD_A)).toBe(2);

    const drop = { change: { kind: "drop" } };
    const stamp = (await ok(post("/mcp", drop))).revision;
    await ok(post("/mcp", { ...drop, revision: stamp }));
    expect((await post("/export", undefined, "GET")).status).toBe(404);
  });

  it("purges a deleted world where it is", async () => {
    const env = makeEnv();
    await seedVectors(env);
    await ok(post("", undefined, "DELETE"));
    db.raw.exec("UPDATE worlds SET expire_time = '2020-01-01'");
    expect(await runPurgeSweep(env)).toEqual({ purged: 1, failed: 0 });
    for (const table of ["quads", "chunks", "world_versions"]) {
      expect(await rowsIn(store(), table, WORLD_A)).toBe(0);
    }
    expect(here().store.size).toBe(0);
    const world = {
      worldId: WORLD_A,
      ...(connected && {
        database: {
          id: "cdb_1",
          storageId: "sto_1",
          state: "connected" as const,
        },
      }),
    };
    expect(await deleteWorldData(env, world, purgeBudget())).toBe(true);
  });

  /** seedReadyWorld checks our index, so import again into the right one. */
  async function seedVectors(env: ReturnType<typeof makeEnv>) {
    if (!connected) return seedReadyWorld(env);
    await setCredential(env, "ns-1", "openai", SECRET_KEY);
    await setWorldState(env, WORLD_A, "ready", MODEL);
    await ok(importTurtle(env, WORLD_A, REMOVED, KEPT));
  }
});
