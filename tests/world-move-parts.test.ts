import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearSdkCache } from "@/lib/world-db";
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

// Moves a world that is too large for one import, in parts of its export.
// Runs the real @wazootech/worlds-cloudflare engine.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

useCleanupHarness();

const N_QUADS = "application/n-quads";

function send(worldId: string, data: string, extra = {}) {
  clearSdkCache(); // as a new isolate would
  return http(makeEnv(), "w-token", `/worlds/${worldId}/import`, {
    method: "POST",
    body: JSON.stringify({ data, contentType: N_QUADS, ...extra }),
  });
}

async function load(worldId: string, data: string, extra = {}) {
  expect((await send(worldId, data, extra)).status).toBe(200);
}

async function exported(worldId: string) {
  const query = `format=${encodeURIComponent(N_QUADS)}&includeInferred=false`;
  const path = `/worlds/${worldId}/export?${query}`;
  const res = await http(makeEnv(), "w-token", path);
  expect(res.status).toBe(200);
  return (await res.text()).trim().split("\n");
}

function parts(lines: string[], size: number): string[] {
  const found: string[] = [];
  for (let i = 0; i < lines.length; i += size) {
    found.push(lines.slice(i, i + size).join("\n"));
  }
  return found;
}

const setShacl = (shacl: boolean) =>
  http(makeEnv(), "w-token", `/worlds/${WORLD_B}`, {
    method: "PATCH",
    body: JSON.stringify({ shacl }),
  });

const count = (worldId: string) =>
  (
    db.raw
      .prepare("SELECT COUNT(*) AS n FROM quads WHERE world_id = ?")
      .get(worldId) as { n: number }
  ).n;

beforeEach(async () => {
  for (const table of ["world_shacl", "world_storage"]) {
    db.raw.exec(`DELETE FROM ${table}`);
  }
  await addWorld(WORLD_B, "ns-1");
});

const LINKED = `
  <urn:ann> <urn:home> [ <urn:city> "Turin" ; <urn:near> ( <urn:a> <urn:b> ) ] .
  <urn:g> { <urn:ann> <urn:knows> _:bob . }
  _:bob <urn:name> "Bob" ; <urn:said> <<( _:bob <urn:age> 7 )>> .
`;

describe("the parts of one document", () => {
  beforeEach(() => load(WORLD_A, LINKED, { contentType: "application/trig" }));

  it("share their blank nodes", async () => {
    const lines = await exported(WORLD_A);
    expect(lines.length).toBeGreaterThan(8);
    for (const part of parts(lines, 1)) {
      await load(WORLD_B, part, { document: "ann.nq" });
    }
    expect(await factsOf(WORLD_B)).toEqual(await factsOf(WORLD_A));
    // Sending a part again adds nothing.
    await load(WORLD_B, lines[0]!, { document: "ann.nq" });
    expect(count(WORLD_B)).toBe(lines.length);
  });

  it("come apart without the document's name", async () => {
    for (const part of parts(await exported(WORLD_A), 1)) {
      await load(WORLD_B, part);
    }
    expect(count(WORLD_B)).toBe(count(WORLD_A));
    await expect(factsOf(WORLD_B)).resolves.not.toEqual(await factsOf(WORLD_A));
  });
});

it("keeps the blank nodes of two documents apart", async () => {
  await load(WORLD_A, '_:x <urn:name> "Ann" .', { document: "a" });
  await load(WORLD_A, '_:x <urn:name> "Bob" .', { document: "b" });
  await load(WORLD_A, '_:x <urn:name> "Cy" .');
  const query = "SELECT DISTINCT ?x { ?x <urn:name> ?n }";
  const res = await sparql(makeEnv(), WORLD_A, query);
  const { results } = await readJson<{ results: { bindings: unknown[] } }>(res);
  expect(results.bindings).toHaveLength(3);
});

it.each([
  [{ contentType: "text/turtle" }, '_:x <urn:p> "a" .'],
  [{ contentType: "application/json" }, "[]"],
  [{ contentType: "text/plain" }, "text"],
  [{}, '<urn:a> <urn:p> [ <urn:q> "b" ] .'],
  [{}, "<urn:a> <urn:p> ( <urn:b> ) ."],
])("refuses a part whose nodes have no labels: %o %s", async (extra, data) => {
  const res = await send(WORLD_A, data, { document: "a", ...extra });
  expect(res.status).toBe(400);
  const { error } = await readJson<ErrorBody>(res);
  expect(error.code).toBe("INVALID_ARGUMENT");
  expect(error.message).toContain("document");
});

it("moves shapes in parts when the new world doesn't check yet", async () => {
  const shapes = `<https://wazoo.dev/ns/worlds#shapes> {
    <urn:shape> <http://www.w3.org/ns/shacl#targetClass> <urn:Person> ;
      a <http://www.w3.org/ns/shacl#NodeShape> ;
      <http://www.w3.org/ns/shacl#property> [
        <http://www.w3.org/ns/shacl#path> <urn:name> ;
        <http://www.w3.org/ns/shacl#minCount> 1 ] . }
    <urn:ann> a <urn:Person> ; <urn:name> "Ann" .`;
  await load(WORLD_A, shapes, { contentType: "application/trig" });
  const lines = await exported(WORLD_A);
  // Shapes first and the name last, the worst order.
  const place = (line: string) =>
    line.includes("#shapes") ? 0 : line.includes("urn:name") ? 2 : 1;
  const ordered = parts(
    lines.sort((a, b) => place(a) - place(b)),
    1,
  );
  const statuses = async () => {
    const seen: number[] = [];
    for (const part of ordered) {
      seen.push((await send(WORLD_B, part, { document: "s" })).status);
    }
    return seen;
  };
  expect(await statuses()).toContain(422);

  expect((await setShacl(false)).status).toBe(200);
  expect(new Set(await statuses())).toEqual(new Set([200]));
  expect((await setShacl(true)).status).toBe(200);
  expect(await factsOf(WORLD_B)).toEqual(await factsOf(WORLD_A));
  const query = "INSERT DATA { <urn:bob> a <urn:Person> }";
  expect((await sparql(makeEnv(), WORLD_B, query)).status).toBe(422);
});

/** What each node of a world says, whatever its label is. */
const nodesOf = (worldId: string) =>
  db.raw
    .prepare(
      `SELECT facts FROM (SELECT group_concat(p || ' ' || o, char(10)) AS facts
         FROM (SELECT * FROM quads WHERE world_id = ? ORDER BY s, p, o)
         GROUP BY s) ORDER BY facts`,
    )
    .all(worldId);
const usedBytes = (worldId: string) =>
  (
    db.raw
      .prepare("SELECT bytes FROM world_storage WHERE world_id = ?")
      .get(worldId) as { bytes: number }
  ).bytes;

it("moves a full world there and back", async () => {
  const facts = Array.from(
    { length: 14_500 },
    (_, i) =>
      `_:p${i % 3_000} <http://xmlns.com/foaf/0.1/p${i % 7}> "Person number ${i}" .`,
  );
  const move = async (lines: string[], to: string, document: string) => {
    for (const part of parts(lines, 5_000)) await load(to, part, { document });
  };
  await move(facts, WORLD_A, "facts");
  const nodes = nodesOf(WORLD_A);
  expect(nodes).toHaveLength(3_000);
  // Close to the 37.5 MB a world may hold, and one more import would not fit.
  expect(usedBytes(WORLD_A)).toBeGreaterThan(36_500_000);

  await move(await exported(WORLD_A), WORLD_B, "there");
  expect(nodesOf(WORLD_B)).toEqual(nodes);
  expect(usedBytes(WORLD_B)).toBe(usedBytes(WORLD_A));

  const res = await sparql(makeEnv(), WORLD_A, "CLEAR ALL");
  expect(res.status).toBe(200);
  await move(await exported(WORLD_B), WORLD_A, "back");
  expect(nodesOf(WORLD_A)).toEqual(nodes);
});
