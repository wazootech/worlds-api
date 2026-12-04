import { describe, expect, it, vi } from "vitest";
import {
  call,
  db,
  envOf,
  flush,
  FOREIGN,
  MISSING,
  storedUsage,
  useUsageDb,
  WORLD,
} from "./helpers/world-usage-harness";

// Runs the real @wazootech/worlds-cloudflare engine on SQLite.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useUsageDb();

const DAY = "2026-12-04";
const TWO = '<urn:a> <urn:p> "1" . <urn:a> <urn:p> "2" .';
const routes: Array<[name: string, body: unknown]> = [
  ["search", { query: "a" }],
  ["sparql", { query: "ASK { ?s ?p ?o }" }],
  ["import", { data: TWO }],
  ["export", undefined],
  ["infer", {}],
  ["provenance", { subject: "urn:a" }],
  ["reindex", {}],
];

describe("requests", () => {
  it.each(routes)("%s counts one per authorized call", async (name, body) => {
    await call(`/worlds/${WORLD}/${name}`, "ns-key", body);
    await flush();
    expect(storedUsage().map((row) => row.slice(0, 2))).toEqual([[DAY, 1]]);
  });

  it.each(routes)("%s counts no refused caller", async (name, body) => {
    const path = `/worlds/${WORLD}/${name}`;
    // Search, export and provenance read. SPARQL decides by the query.
    const reads = ["search", "sparql", "export", "provenance"].includes(name);
    const wrongScope = reads ? "write-key" : "read-key";
    for (const [token, status] of [
      [null, 401],
      ["no-such-key", 401],
      ["other-key", 403],
      ["sibling-key", 403],
      [wrongScope, 403],
    ] as const) {
      const res = await call(path, token, body);
      expect([token, res.status]).toEqual([token, status]);
    }
    const missing = await call(`/worlds/${MISSING}/${name}`, "ns-key", body);
    expect(missing.status).toBe(404);
    await flush();
    expect(db.raw.prepare("SELECT * FROM world_usage").all()).toEqual([]);
  });

  it("counts a call that fails after the access check", async () => {
    const res = await call(`/worlds/${WORLD}/infer`, "ns-key", {});
    expect(res.status).toBe(409); // inference is off for this world
    await flush();
    expect(storedUsage()).toEqual([[DAY, 1, 0, 0, 0]]);
  });
});

describe("the other counts", () => {
  const run = async (name: string, body?: unknown, env = envOf()) =>
    (await call(`/worlds/${WORLD}/${name}`, "world-key", body, env)).status;

  it("counts SPARQL queries and updates, not ones it can't start", async () => {
    expect(await run("sparql", { query: "ASK { ?s ?p ?o }" })).toBe(200);
    const insert = { query: 'INSERT DATA { <urn:a> <urn:p> "1" }' };
    expect(await run("sparql", insert)).toBe(200);
    expect(await run("sparql", { query: "not SPARQL" })).toBe(400);
    await flush();
    expect(storedUsage()).toEqual([[DAY, 2, 2, 0, 0]]);
  });

  it.each([
    ["text/turtle", TWO, 2],
    ["text/plain", "one line\nanother\n\nthird", 3],
    [
      "application/json",
      '[{"subject":"urn:a","predicate":"urn:p","object":"1"}]',
      1,
    ],
  ])(
    "counts the statements of an accepted %s import",
    async (type, data, n) => {
      expect(await run("import", { data, contentType: type })).toBe(200);
      // The same again: accepted, so counted, though it stores nothing new.
      expect(await run("import", { data, contentType: type })).toBe(200);
      expect(await run("import", { data: "<urn:a> <urn:p>" })).toBe(400);
      await flush();
      expect(storedUsage()).toEqual([[DAY, 3, 0, 2 * n, 0]]);
    },
  );

  it("counts what an export returns, not what the world holds", async () => {
    await run("import", { data: TWO });
    expect(await run("export?limit=1")).toBe(200);
    expect(await run("export?format=text/turtle")).toBe(200);
    expect(await run("export?limit=0")).toBe(400);
    await flush();
    expect(storedUsage()).toEqual([[DAY, 4, 0, 2, 3]]);
  });

  it("keeps worlds apart and adds to what is stored", async () => {
    for (let i = 0; i < 2; i++) {
      await run("import", { data: TWO });
      await run("export");
      if (i === 0) await call(`/worlds/${FOREIGN}/export`, "other-key");
      await flush();
    }
    expect(storedUsage()).toEqual([[DAY, 4, 0, 4, 4]]);
    expect(storedUsage(FOREIGN)).toEqual([[DAY, 1, 0, 0, 0]]);
  });

  it("doesn't spend the namespace's write budget", async () => {
    const env = envOf({ NAMESPACE_DAILY_ROW_WRITE_BUDGET: "1000" });
    await run("export", undefined, env);
    await run("sparql", { query: "ASK { ?s ?p ?o }" }, env);
    await flush();
    expect(storedUsage()).toEqual([[DAY, 2, 1, 0, 0]]);
    expect(db.raw.prepare("SELECT * FROM namespace_write_usage").all()).toEqual(
      [],
    );
  });
});
