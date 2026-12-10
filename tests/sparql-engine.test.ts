import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearSdkCache } from "@/lib/world-db";
import {
  http,
  makeEnv,
  sparql,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson, type ErrorBody } from "./helpers/json";

// Runs the real engine on every copy the Worlds packages load. If the lockfile
// ever holds a second, older engine, these fail.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

const PREFIXES =
  "PREFIX : <urn:> PREFIX xsd: <http://www.w3.org/2001/XMLSchema#> ";
const run = (query: string) => sparql(makeEnv(), WORLD_A, PREFIXES + query);

async function select(query: string) {
  const res = await run(query);
  expect(res.status).toBe(200);
  const { results } = await readJson<{
    results: { bindings: Record<string, { value: string }>[] };
  }>(res);
  return results.bindings.map((row) => row.x?.value).sort();
}

beforeEach(async () => {
  const res = await http(makeEnv(), "w-token", `/worlds/${WORLD_A}/import`, {
    method: "POST",
    body: JSON.stringify({
      data: `@prefix : <urn:> . @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
        :old :born "1990-05-01"^^xsd:date ; :n 1 .
        :new :born "2005-05-01"^^xsd:date ; :n 2 .
        :odd :n "three" .`,
    }),
  });
  expect(res.status).toBe(200);
});

describe("the SPARQL engine behind the API", () => {
  it("runs patterns, and says so when one is not supported", async () => {
    const find = (pattern: string) =>
      `SELECT ?x { :odd :n ?n FILTER(REGEX(?n, "${pattern}", "i"))
        BIND(REPLACE(?n, "(e+)$", "<$1>") AS ?x) }`;
    expect(await select(find("^TH"))).toEqual(["thr<ee>"]);

    const res = await run(find("th(?=ree)"));
    expect(res.status).toBe(400);
    const { error } = await readJson<ErrorBody>(res);
    expect(error.message).toContain('"th(?=ree)" is not supported');
  });

  it("keeps blank nodes from different isolates apart", async () => {
    for (const name of ["Ann", "Bob"]) {
      clearSdkCache(); // a new isolate starts with a new engine
      expect((await run(`INSERT DATA { [] :name "${name}" }`)).status).toBe(
        200,
      );
    }
    expect(await select("SELECT DISTINCT ?x { ?x :name ?name }")).toHaveLength(
      2,
    );
  });

  it("compares dates by value, in queries and in deletes", async () => {
    const old = '?x :born ?d FILTER(?d < "2000-01-01"^^xsd:date)';
    expect(await select(`SELECT ?x { ${old} }`)).toEqual(["urn:old"]);
    await run(`DELETE { ?x :born ?d } WHERE { ${old} }`);
    expect(await select("SELECT ?x { ?x :born ?d }")).toEqual(["urn:new"]);
  });

  it("drops rows where != compares a number with text", async () => {
    expect(await select("SELECT ?x { ?x :n ?n FILTER(?n != 1) }")).toEqual([
      "urn:new",
    ]);
  });

  it.each([
    "SELECT (MAX(?n) AS ?n) { ?x :n ?n }",
    "SELECT ?x (COUNT(*) AS ?count) { ?x ?p ?o }",
  ])("answers 400 to a query SPARQL forbids: %s", async (query) => {
    const res = await run(query);
    expect(res.status).toBe(400);
    expect((await readJson<ErrorBody>(res)).error.message).not.toBe("");
  });
});
