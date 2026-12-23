import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  addWorld,
  db,
  http,
  makeEnv,
  sparql,
  useCleanupHarness,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";
import { readJson, type ErrorBody } from "./helpers/json";
import { factsOf } from "./helpers/same-facts";

// Moves a world as its owner does: exports it and imports the file into a new
// one. Runs the real @wazootech/worlds-cloudflare engine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

const FACTS = `
  @prefix ex: <http://example.org/> .
  @prefix sh: <http://www.w3.org/ns/shacl#> .
  @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
  @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
  ex:Employee rdfs:subClassOf ex:Person .
  ex:ann a ex:Employee ; ex:name "Ann", "Anne"@fr, "http://not-an-address" ;
    ex:age 41 ; ex:born "1984-02-01"^^xsd:date ; ex:rtl "شكرا"@ar--rtl ;
    ex:motto """a "quoted"
line # 🐧""" ;
    ex:home [ ex:city "Turin" ; ex:near ( ex:a ex:b ) ] .
  ex:g { ex:ann ex:knows _:shared . _:shared ex:name "Bob" . }
  ex:h { _:shared ex:age 7 . }
  _:graph { ex:ann ex:said "in an unnamed graph" . }
  <https://wazoo.dev/ns/worlds#shapes> {
    ex:Person1 a sh:NodeShape ; sh:targetClass ex:Person ;
      sh:property [ sh:path ex:name ; sh:minCount 1 ] ;
      sh:property [ sh:path ex:status ; sh:in ( "in" "out" ) ] .
  }
`;
const INFERRED =
  '["http://example.org/ann","http://www.w3.org/1999/02/22-rdf-syntax-ns#type",["http://example.org/Person","NamedNode"],';

async function load(worldId: string, data: string, contentType: string) {
  const res = await http(makeEnv(), "w-token", `/worlds/${worldId}/import`, {
    method: "POST",
    body: JSON.stringify({ data, contentType }),
  });
  expect(res.status).toBe(200);
}

async function exported(format: string, query = "") {
  const path = `/worlds/${WORLD_A}/export?format=${encodeURIComponent(format)}`;
  const res = await http(makeEnv(), "w-token", path + query);
  expect(res.status).toBe(200);
  return res.text();
}

const infer = (worldId: string) =>
  http(makeEnv(), "w-token", `/worlds/${worldId}`, {
    method: "PATCH",
    body: JSON.stringify({ inference: { enabled: true } }),
  });

beforeEach(async () => {
  db.raw.exec("DELETE FROM world_inference");
  await addWorld(WORLD_B, "ns-1");
});

describe.each(["application/n-quads", "application/trig", "text/turtle"])(
  "a world moved as %s",
  (format) => {
    it("has the same facts, literals, graphs, blank nodes and shapes", async () => {
      await load(WORLD_A, FACTS, "application/trig");
      await load(WORLD_B, await exported(format), format);
      const facts = await factsOf(WORLD_A);
      expect(facts.length).toBeGreaterThan(30);
      expect(await factsOf(WORLD_B)).toEqual(facts);

      const query = "INSERT DATA { <urn:x> a <http://example.org/Person> }";
      const res = await sparql(makeEnv(), WORLD_B, query);
      expect(res.status).toBe(422);
      const { error } = await readJson<ErrorBody>(res);
      expect(error.code).toBe("SHACL_VIOLATION");
    });

    it("infers again what the world inferred", async () => {
      await infer(WORLD_A);
      await infer(WORLD_B);
      await load(WORLD_A, FACTS, "application/trig");
      await load(WORLD_B, await exported(format), format);
      const facts = await factsOf(WORLD_A);
      expect(facts.filter((fact) => fact.includes("inferred"))).toHaveLength(1);
      expect(await factsOf(WORLD_B)).toEqual(facts);
    });
  },
);

it("stores inferred facts as stated ones when the export has them", async () => {
  await infer(WORLD_A);
  await load(WORLD_A, FACTS, "application/trig");
  const all = await exported("application/n-quads", "&includeInferred=true");
  const stated = await exported("application/n-quads");
  const same = await exported("application/n-quads", "&includeInferred=false");
  expect(same).toBe(stated);
  expect(all.trim().split("\n")).toHaveLength(
    stated.trim().split("\n").length + 1,
  );
  await load(WORLD_B, all, "application/n-quads");
  const moved = await factsOf(WORLD_B);
  expect(moved.find((fact) => fact.startsWith(INFERRED))).toContain("stated");
});

it("leaves inferred facts out of every page and of the count", async () => {
  await infer(WORLD_A);
  const people = Array.from({ length: 5 }, (_, i) => `ex:p${i} a ex:C .`);
  const data = `@prefix ex: <http://example.org/> .
    ex:C <http://www.w3.org/2000/01/rdf-schema#subClassOf> ex:D .
    ${people.join("\n")}`;
  await load(WORLD_A, data, "text/turtle");
  const lines: string[] = [];
  for (const offset of [0, 2, 4]) {
    const page = `&limit=2&offset=${offset}`;
    lines.push(
      ...(await exported("application/n-quads", page)).trim().split("\n"),
    );
  }
  expect(new Set(lines).size).toBe(6);
  expect(lines.filter((line) => /type> <.*\/D>/.test(line))).toEqual([]);
});

it("says so when the database can't tell which facts are inferred", async () => {
  await load(WORLD_A, "<urn:a> <urn:p> <urn:b> .", "text/turtle");
  const before = await exported("application/n-quads");
  db.raw.exec("ALTER TABLE quads DROP COLUMN derived");
  const res = await http(makeEnv(), "w-token", `/worlds/${WORLD_A}/export`);
  expect(res.status).toBe(409);
  const { error } = await readJson<ErrorBody>(res);
  expect(error.code).toBe("INFERENCE_UNAVAILABLE");
  expect(error.message).toContain("includeInferred=true");
  const all = await exported("application/n-quads", "&includeInferred=true");
  expect(all).toBe(before);
});
