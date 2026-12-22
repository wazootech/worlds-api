import { beforeEach, describe, expect, it, vi } from "vitest";
import { afterMeasuring } from "@/lib/world-storage/measure";
import { clearSdkCache } from "@/lib/world-db";
import {
  addWorld,
  db,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

// Runs the real @wazootech/worlds-cloudflare engine on SQLite, so a new engine
// version that writes in another way than limitedDatabase expects fails here.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

useCleanupHarness();

beforeEach(() => {
  db.raw.exec("DELETE FROM world_storage");
  db.raw.exec("DELETE FROM namespace_storage_limit");
});

const env = (limit?: number) => ({
  ...makeEnv(),
  ...(limit && { WORLD_STORAGE_LIMIT_BYTES: String(limit) }),
});

async function call(
  limit: number | undefined,
  path: string,
  body: unknown,
  world = WORLD_A,
) {
  clearSdkCache(); // It keeps the limit of the environment it was made with.
  const res = await http(env(limit), "w-token", `/worlds/${world}/${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    reason: ((await readJson(res)) as { error?: { reason: string } }).error
      ?.reason,
  };
}
const fact = (id: string, text = "x".repeat(300)) =>
  `<urn:${id}> <urn:p> "${text}" .`;
const add = (id: string, limit?: number, world?: string) =>
  call(limit, "import", { data: fact(id) }, world);
const update = (query: string, limit?: number) =>
  call(limit, "sparql", { query });

const one = <T>(sql: string) => db.raw.prepare(sql).get() as T;
const stored = (world = WORLD_A) =>
  one<{ bytes: number; exact: number }>(
    `SELECT bytes, exact FROM world_storage WHERE world_id = '${world}'`,
  );
const quads = () => one<{ n: number }>("SELECT COUNT(*) AS n FROM quads").n;
const FULL = { status: 413, reason: "STORAGE_LIMIT_EXCEEDED" };
const OK = { status: 200, reason: undefined };
const count = () =>
  afterMeasuring(
    env(),
    { worldId: WORLD_A, namespace: "ns-1" },
    async () => null,
  );

describe("a world's storage", () => {
  it("is charged on every write, by about what a count finds", async () => {
    await add("a");
    const first = stored().bytes;
    expect(first).toBeGreaterThan(300 * 8);
    await update(`INSERT DATA { ${fact("b")} }`);
    const charged = stored();
    expect(charged).toMatchObject({ exact: 0 });
    await count();
    expect(stored()).toEqual({ bytes: charged.bytes, exact: 1 });
    expect(charged.bytes).toBeGreaterThan(first * 1.9);
  });

  it("refuses imports and inserts over the limit, and stores nothing", async () => {
    await add("a");
    const limit = stored().bytes + 100;
    expect(await add("b", limit)).toEqual(FULL);
    expect(await update(`INSERT DATA { ${fact("b")} }`, limit)).toEqual(FULL);
    expect(quads()).toBe(1);
    expect(await add("b")).toEqual(OK);
  });

  it("keeps reads, exports and deletes, which make room again", async () => {
    await add("a");
    await add("b");
    const limit = stored().bytes;
    expect(await add("c", limit)).toEqual(FULL);
    expect(await update("SELECT * { ?s ?p ?o }", limit)).toEqual(OK);
    const exported = await http(
      env(limit),
      "w-token",
      `/worlds/${WORLD_A}/export`,
      { method: "GET" },
    );
    expect(exported.status).toBe(200);
    expect(await update(`DELETE DATA { ${fact("a")} }`, limit)).toEqual(OK);
    expect(await add("c", limit)).toEqual(OK);
  });

  it("counts the chunks of deleted facts until it removes them", async () => {
    const chunks = () =>
      one<{ n: number }>("SELECT COUNT(*) AS n FROM chunks").n;
    await add("a");
    const { bytes } = stored();
    await update("DELETE WHERE { ?s ?p ?o }");
    expect(chunks()).toBe(1);
    // One with a vector stays, and counts, until its vector is removed.
    db.raw.exec("UPDATE chunks SET vector = x'00000000'");
    await count();
    expect(chunks()).toBe(1);
    expect(stored().bytes).toBeGreaterThan(0);
    db.raw.exec("UPDATE chunks SET vector = NULL");
    await update("INSERT DATA { <urn:n> <urn:p> 1 }");
    await count();
    expect(chunks()).toBeLessThanOrEqual(1);
    expect(stored().bytes).toBeLessThan(bytes);
  });

  it("covers a world from before the limit, which stays readable", async () => {
    await add("a");
    db.raw.exec("DELETE FROM world_storage");
    expect(await add("b", 100)).toEqual(FULL);
    expect(stored().exact).toBe(1);
    expect(await update("ASK { ?s ?p ?o }", 100)).toEqual(OK);
  });

  it("covers inferred quads and provenance records, and still deletes", async () => {
    db.raw.exec(`INSERT INTO world_provenance VALUES ('${WORLD_A}', 1, '')`);
    db.raw.exec(
      `INSERT INTO world_inference (world_id, enabled, update_time) VALUES ('${WORLD_A}', 1, '')`,
    );
    const rdfs = "http://www.w3.org/2000/01/rdf-schema#";
    const data = `<urn:C> <${rdfs}subClassOf> <urn:D> . <urn:i> a <urn:C> .`;
    expect(await call(undefined, "import", { data })).toEqual(OK);
    const written = quads();
    expect(written).toBeGreaterThan(2);
    const charged = stored().bytes;
    await count();
    expect(charged / stored().bytes).toBeCloseTo(1, 0);
    expect(await call(100, "infer", {})).toEqual(FULL);
    expect(quads()).toBe(written);
    expect(await update(`DELETE DATA { ${data} }`, 100)).toEqual(OK);
    expect(quads()).toBeLessThan(written);
    db.raw.exec("DELETE FROM world_provenance; DELETE FROM world_inference");
  });

  it("refuses a reindex of a full world before it clears the index", async () => {
    await add("a");
    expect(await call(100, "reindex", {})).toEqual(FULL);
    expect(one("SELECT COUNT(*) AS n FROM chunks")).toEqual({ n: 1 });
  });

  it("counts a full world once, not at each refused write", async () => {
    await add("a");
    await add("b", 100);
    const spy = vi.spyOn(db, "prepare");
    await add("b", 100);
    const counted = spy.mock.calls.filter(([sql]) =>
      /INTO world_storage[\s\S]*FROM quads/.test(sql),
    );
    spy.mockRestore();
    expect(counted).toHaveLength(0);
  });
});

describe("a namespace's storage", () => {
  it("raises the limit of its worlds with its own", async () => {
    await add("a");
    db.raw.exec(
      "INSERT INTO namespace_storage_limit VALUES ('ns-1', 1000000, '')",
    );
    expect(await add("b", 100)).toEqual(OK);
  });

  it("has room for ten full worlds, deleted ones included", async () => {
    await addWorld(WORLD_B, "ns-1");
    await add("a", undefined, WORLD_B);
    const size = stored(WORLD_B).bytes;
    db.raw.exec(
      "UPDATE worlds SET state = 'deleted' WHERE world_id != '" + WORLD_A + "'",
    );
    db.raw.exec(`UPDATE world_storage SET bytes = ${size * 20}, exact = 1`);
    expect(await add("b", size * 2)).toEqual(FULL);
    // A count that is out of date is corrected before a write is refused.
    db.raw.exec("UPDATE world_storage SET exact = 0");
    expect(await add("b", size * 2)).toEqual(OK);
    expect(stored(WORLD_B)).toEqual({ bytes: size, exact: 1 });
  });

  it("counts worlds from before the limit before it takes a write", async () => {
    await addWorld(WORLD_B, "ns-1");
    await call(
      undefined,
      "import",
      { data: fact("a", "x".repeat(9000)) },
      WORLD_B,
    );
    db.raw.exec(
      "UPDATE worlds SET state = 'deleted' WHERE display_name = 'w' AND world_id != '" +
        WORLD_A +
        "'",
    );
    db.raw.exec("DELETE FROM world_storage");
    // Room in the world itself, but the deleted one fills the namespace.
    expect(await add("b", 5_000)).toEqual(FULL);
    expect(stored(WORLD_B).bytes).toBeGreaterThan(50_000);
    expect(await add("b", 50_000)).toEqual(OK);
  });
});
