import { SHAPES_GRAPHS } from "@wazootech/worlds-sdk/shacl";
import { it, expect, vi } from "vitest";
import {
  addApiKey,
  db,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";
import { commitGuard } from "@/routes/mcp/revision";
vi.setConfig({ testTimeout: 30000 });
useCleanupHarness();
const fact = {
  kind: "update",
  subject: "urn:ethan",
  predicate: "urn:name",
  object: "Ethan",
};
const call = (body: unknown, token = "w-token", path = "mcp") =>
  http(makeEnv(), token, `/worlds/${WORLD_A}/${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
async function preview(change: unknown) {
  const response = await call({ change });
  expect(response.status, await response.clone().text()).toBe(200);
  return readJson<{
    revision: string;
    added: string[];
    removed: string[];
    violations: unknown[];
  }>(response);
}
it("previews without writes and commits once at the previewed version", async () => {
  await addApiKey("reader", "ns-1", ["data:read"]);
  const p = await preview(fact);
  expect(p.added).toEqual(['<urn:ethan> <urn:name> "Ethan" .']);
  expect((await preview(fact)).added).toEqual(p.added);
  const commit = { change: fact, revision: p.revision };
  expect((await call(commit, "reader")).status).toBe(403);
  const result = await call(commit);
  expect(result.status, await result.clone().text()).toBe(200);
  expect((await preview(fact)).added).toEqual([]);
  expect((await call(commit)).status).toBe(409);
  const drop = await preview({ kind: "drop" });
  const replace = { ...fact, previousObject: "Ethan", object: "Gregory" };
  const update = await preview(replace);
  expect(update.removed).toEqual(p.added);
  expect(
    (await call({ change: replace, revision: update.revision })).status,
  ).toBe(200);
  expect(
    (await call({ change: { kind: "drop" }, revision: drop.revision })).status,
  ).toBe(409);
  const fresh = await preview({ kind: "drop" });
  expect(
    (await call({ change: { kind: "drop" }, revision: fresh.revision })).status,
  ).toBe(200);
});
it("rolls back a late write in the same D1 batch", async () => {
  const { revision } = await preview(fact);
  await call({ change: fact, revision });
  await expect(
    makeEnv().DB.batch([
      commitGuard(makeEnv(), { worldId: WORLD_A }, revision),
      makeEnv().DB.prepare("DELETE FROM worlds"),
    ]),
  ).rejects.toThrow();
  expect((await preview(fact)).added).toEqual([]);
});
it.each(SHAPES_GRAPHS)(
  "returns violations of the shapes in %s and refuses the same commit",
  async (graph) => {
    const query = `INSERT DATA { GRAPH <${graph}> { <urn:shape> a <http://www.w3.org/ns/shacl#NodeShape> ; <http://www.w3.org/ns/shacl#targetNode> <urn:ethan> ; <http://www.w3.org/ns/shacl#property> <urn:property> . <urn:property> <http://www.w3.org/ns/shacl#path> <urn:name> ; <http://www.w3.org/ns/shacl#maxCount> 0 . } }`;
    expect((await call({ query }, "w-token", "sparql")).status).toBe(200);
    const p = await preview(fact);
    expect(p.violations.length).toBeGreaterThan(0);
    expect((await call({ change: fact, revision: p.revision })).status).toBe(
      422,
    );
  },
);
it("attributes named graph changes to MCP", async () => {
  db.raw
    .prepare(
      "INSERT OR REPLACE INTO world_provenance(world_id,enabled,update_time) VALUES (?,1,?)",
    )
    .run(WORLD_A, new Date().toISOString());
  const change = { ...fact, graph: "urn:work", object: { iri: "urn:gregory" } };
  const p = await preview(change);
  const result = await call({ change, revision: p.revision });
  expect(result.status, await result.clone().text()).toBe(200);
  expect((await preview(change)).added).toEqual([]);
  expect(
    db.raw
      .prepare(
        "SELECT source FROM provenance WHERE world_id=? AND source='mcp'",
      )
      .get(WORLD_A),
  ).toBeTruthy();
});
