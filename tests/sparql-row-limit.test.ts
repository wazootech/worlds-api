import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@/env";
import { fromBindings } from "@/env";
import { LIMITS, sparqlMaxRows } from "@/lib/abuse";
import {
  http,
  makeEnv,
  sparql,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson, type ErrorBody } from "./helpers/json";

// Runs the real engine, so a version without a row limit fails here.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

const FACTS = 20;
const run = (query: string, maxRows?: string) =>
  sparql(
    makeEnv({ SPARQL_MAX_ROWS: maxRows }),
    WORLD_A,
    `PREFIX : <urn:> ${query}`,
  );

async function count(pattern: string) {
  const res = await run(`SELECT (COUNT(*) AS ?n) { ${pattern} }`);
  expect(res.status).toBe(200);
  const { results } = await readJson<{
    results: { bindings: { n: { value: string } }[] };
  }>(res);
  return Number(results.bindings[0].n.value);
}

async function expectRowLimit(res: Response, limit: number) {
  expect(res.status).toBe(400);
  const { error } = await readJson<ErrorBody>(res);
  expect(error.code).toBe("QUERY_TOO_LARGE");
  expect(error.message).toContain(`limit of ${limit} rows`);
  expect(error.message).toContain("more specific");
}

async function load(facts: string[]) {
  // More than a world may store by default.
  const env = makeEnv({ WORLD_STORAGE_LIMIT_BYTES: "1000000000" });
  const res = await http(env, "w-token", `/worlds/${WORLD_A}/import`, {
    method: "POST",
    body: JSON.stringify({ data: facts.join(" ") }),
  });
  expect(res.status).toBe(200);
}

beforeEach(() =>
  load(Array.from({ length: FACTS }, (_, i) => `<urn:s${i}> <urn:p> ${i} .`)),
);

describe("row limit for SPARQL queries", () => {
  it.each([
    "SELECT ?s { ?s :p ?o }",
    "SELECT (COUNT(*) AS ?n) { ?s :p ?o }",
    "SELECT ?s { ?s :p ?o } LIMIT 1",
    "SELECT ?n { { SELECT (COUNT(*) AS ?n) { ?s :p ?o } } }",
    "ASK { ?s :p ?o FILTER(?o < 0) }",
  ])("stops a query that builds more rows: %s", async (query) => {
    await expectRowLimit(await run(query, "10"), 10);
  });

  it("stops a query over long text before it builds that many rows", async () => {
    const text = "x".repeat(200_000);
    await load(
      Array.from({ length: 8 }, (_, i) => `<urn:t${i}> <urn:text> "${text}" .`),
    );
    const query = "SELECT ?s { ?s :text ?text }";
    const res = await run(query, "10");
    expect((await readJson<ErrorBody>(res.clone())).error.message).toContain(
      "Long text",
    );
    await expectRowLimit(res, 10);
    expect((await run(query)).status).toBe(200);
  });

  it("answers a query that stays under the limit", async () => {
    const res = await run("SELECT ?o { :s3 :p ?o }", "10");
    expect(res.status).toBe(200);
    expect(await count("?s :p ?o")).toBe(FACTS);
  });

  it.each([
    "INSERT { ?s :q ?o } WHERE { ?s :p ?o }",
    "DELETE { ?s :p ?o } WHERE { ?s :p ?o }",
    "DELETE WHERE { ?s :p ?o }",
    "INSERT DATA { :new :p 1 } ; DELETE { ?s :p ?o } WHERE { ?s :p ?o }",
    "DELETE DATA { :s1 :p 1 } ; INSERT { ?s :q ?o } WHERE { ?s :p ?o }",
  ])("writes nothing when it stops an update: %s", async (update) => {
    await expectRowLimit(await run(update, "10"), 10);
    expect(await count("?s :p ?o")).toBe(FACTS);
    expect(await count("?s ?p ?o")).toBe(FACTS);
    expect(await count(":s1 :p 1")).toBe(1);
  });

  it("writes an update that stays under the limit", async () => {
    const res = await run("INSERT { ?s :q 1 } WHERE { ?s :p 3 }", "10");
    expect(res.status).toBe(200);
    expect(await count("?s :q ?o")).toBe(1);
  });
});

describe("SPARQL_MAX_ROWS", () => {
  const read = (value?: unknown) =>
    sparqlMaxRows(fromBindings({ SPARQL_MAX_ROWS: value }) as Env);

  it("is read from the Worker's variables", () => {
    expect(read("250")).toBe(250);
    expect(read(250)).toBe(250);
  });

  it.each([
    undefined,
    "",
    "0",
    0,
    "-1",
    "none",
    "NaN",
    "Infinity",
    "-Infinity",
  ])("keeps the default when it is not a positive number: %s", (value) => {
    expect(LIMITS.sparqlMaxRows).toBe(100_000);
    expect(read(value)).toBe(100_000);
  });
});
