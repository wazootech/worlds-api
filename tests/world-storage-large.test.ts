import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearSdkCache } from "@/lib/world-db";
import {
  db,
  http,
  makeEnv,
  seedReadyWorld,
  useCleanupHarness,
  vectorize,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

// Writes that take the engine more than one D1 batch. A batch that is refused
// after an earlier one was written would lose facts, so the whole write has to
// be refused before the first.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

useCleanupHarness();

const SETTINGS = ["world_provenance", "world_inference", "world_storage"];
beforeEach(() => {
  for (const table of SETTINGS) db.raw.exec(`DELETE FROM ${table}`);
  db.raw.exec("DROP TABLE IF EXISTS provenance");
});

async function call(limit: number | undefined, path: string, body: unknown) {
  clearSdkCache();
  const env = {
    ...makeEnv(),
    ...(limit !== undefined && { WORLD_STORAGE_LIMIT_BYTES: String(limit) }),
  };
  const res = await http(env, "w-token", `/worlds/${WORLD_A}/${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  const { error } = (await readJson(res)) as { error?: { reason?: string } };
  return error?.reason ?? res.status;
}

const facts = (n: number, text: string) =>
  Array.from(
    { length: n },
    (_, i) => `<urn:s${i}> <urn:p> "${text} ${i}" .`,
  ).join("\n");
const REPLACE = (text: string) =>
  `DELETE { ?s ?p ?o } INSERT { ?s ?p ?new } WHERE { ?s ?p ?o BIND(CONCAT("${text}", STR(?s)) AS ?new) }`;
const ROOM = 1_000_000_000;

/** Everything a write can change, apart from the counts themselves. */
function contents() {
  const tables = db.raw
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('quads', 'chunks', 'provenance', 'world_versions')",
    )
    .all() as { name: string }[];
  return tables.map(({ name }) =>
    db.raw.prepare(`SELECT * FROM ${name} ORDER BY 1, 2`).all(),
  );
}
const used = () =>
  (db.raw.prepare("SELECT bytes FROM world_storage").get() as { bytes: number })
    .bytes;
const enable = (table: string) =>
  db.raw.exec(
    `INSERT INTO ${table} (world_id, enabled, update_time) VALUES ('${WORLD_A}', 1, '')`,
  );

describe("a write over the limit changes nothing", () => {
  it.each([
    [10, false],
    [1_500, false],
    [3_000, false],
    [3_000, true],
  ])("replacing %i facts, with provenance: %s", async (n, provenance) => {
    if (provenance) enable("world_provenance");
    expect(await call(ROOM, "import", { data: facts(n, "old") })).toBe(200);
    const before = contents();
    const limit = used() + 1_000;
    const query = REPLACE("x".repeat(300));
    expect(await call(limit, "sparql", { query })).toBe(
      "STORAGE_LIMIT_EXCEEDED",
    );
    expect(contents()).toEqual(before);
    // With room, the same write is stored whole.
    expect(await call(ROOM, "sparql", { query })).toBe(200);
    const row = db.raw
      .prepare("SELECT COUNT(*) AS n, SUM(o LIKE 'xxx%') AS changed FROM quads")
      .get();
    expect(row).toEqual({ n, changed: n });
  });

  it.each([10, 3_000])("several operations on %i facts", async (n) => {
    await call(ROOM, "import", { data: facts(n, "old") });
    const before = contents();
    const text = "x".repeat(9_000);
    const query = `DELETE WHERE { ?s <urn:p> ?o } ; INSERT DATA { <urn:n> <urn:p> "${text}" }`;
    expect(await call(used() + 1_000, "sparql", { query })).toBe(
      "STORAGE_LIMIT_EXCEEDED",
    );
    expect(contents()).toEqual(before);
  });

  it("importing 3,000 facts next to others", async () => {
    await call(ROOM, "import", { data: facts(5, "old") });
    const before = contents();
    const data = facts(3_000, "new");
    expect(await call(used() + 1_000_000, "import", { data })).toBe(
      "STORAGE_LIMIT_EXCEEDED",
    );
    expect(contents()).toEqual(before);
    expect(await call(ROOM, "import", { data })).toBe(200);
  });

  it("inferring 3,000 facts again", async () => {
    const type = "a <urn:C> .";
    const data = [
      "<urn:C> <http://www.w3.org/2000/01/rdf-schema#subClassOf> <urn:D> .",
      ...Array.from({ length: 3_000 }, (_, i) => `<urn:i${i}> ${type}`),
    ].join("\n");
    expect(await call(ROOM, "import", { data })).toBe(200);
    enable("world_inference");
    const before = contents();
    const limit = used() + 1_000;
    expect(await call(limit, "infer", {})).toBe("STORAGE_LIMIT_EXCEEDED");
    expect(contents()).toEqual(before);

    expect(await call(ROOM, "infer", {})).toBe(200);
    const inferred = () =>
      db.raw.prepare("SELECT COUNT(*) AS n FROM quads WHERE derived = 1").get();
    const { n } = inferred() as { n: number };
    expect(n).toBeGreaterThanOrEqual(3_000);
    // Inferring the same facts again only replaces them.
    expect(await call(100, "infer", {})).toBe(200);
    expect(inferred()).toEqual({ n });
  });
});

it.each([false, true])(
  "the largest import fits in a new world by default, with provenance: %s",
  async (provenance) => {
    if (provenance) enable("world_provenance");
    const data = Array.from(
      { length: 10_000 },
      (_, i) =>
        `<http://example.com/person/${i}> <http://xmlns.com/foaf/0.1/name> "Person number ${i}" .`,
    ).join("\n");
    expect(await call(undefined, "import", { data })).toBe(200);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM quads").get()).toEqual({
      n: 10_000,
    });
  },
);

it("charges the facts of a write, not the IDs it lists", async () => {
  enable("world_provenance");
  await call(ROOM, "import", { data: facts(4_000, "old") });
  const full = used();
  const query = `DELETE WHERE { ?s <urn:p> ?o } ; INSERT DATA { <urn:n> <urn:p> "new" }`;
  expect(await call(full + 10_000, "sparql", { query })).toBe(200);
  expect(used() - full).toBeLessThan(10_000);
});

it("a full world takes a delete of any size", async () => {
  await call(ROOM, "import", { data: facts(3_000, "old") });
  expect(await call(100, "sparql", { query: "CLEAR ALL" })).toBe(200);
  expect(db.raw.prepare("SELECT COUNT(*) AS n FROM quads").get()).toEqual({
    n: 0,
  });
  expect(await call(10_000, "import", { data: facts(1, "new") })).toBe(200);
});

it("embeds each text of a large write once", async () => {
  await seedReadyWorld(makeEnv());
  const embedded = vi.spyOn(globalThis, "fetch");
  const texts = () =>
    embedded.mock.calls.flatMap(
      ([, init]) => JSON.parse(String(init?.body)).input as string[],
    );
  const data = facts(1_000, "new");
  expect(await call(10_000, "import", { data })).toBe("STORAGE_LIMIT_EXCEEDED");
  expect(vectorize.store.size).toBe(2);
  const refused = texts().length;
  expect(await call(ROOM, "import", { data })).toBe(200);
  expect(texts().length - refused).toBe(1_000);
  expect(vectorize.store.size).toBe(1_002);
});
