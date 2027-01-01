import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  db,
  http,
  makeEnv,
  useCleanupHarness,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

// The product behavior behind Wazoo's headline claims, over the HTTP routes and
// the real @wazootech/worlds-cloudflare engine. A failure here means public
// copy about provenance, correction, retraction or history is out of date.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

let world = "";

beforeEach(async () => {
  db.raw.exec("DROP TABLE IF EXISTS provenance");
  db.raw.exec("DELETE FROM world_provenance");
  const created = await http(makeEnv(), "w-token", "/worlds", {
    method: "POST",
    body: "{}",
  });
  ({ id: world } = await readJson<{ id: string }>(created));
});

async function post<T>(path: string, body: object): Promise<T> {
  const res = await http(makeEnv(), "w-token", `/worlds/${world}/${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return readJson<T>(res);
}

const load = (data: string, source?: string) =>
  post("import", { data, source });
const sparql = (query: string) => post<object>("sparql", { query });
const provenance = () =>
  post<{ records: Array<Record<string, unknown>> }>("provenance", {
    subject: "urn:car",
  });
/** Everything a reader can still see: query, search and export together. */
async function visible(): Promise<string> {
  const query = await sparql(
    "SELECT ?o WHERE { { ?s ?p ?o } UNION { GRAPH ?g { ?s ?p ?o } } }",
  );
  const search = await post("search", { query: "crimson", minScore: 0 });
  const exported = await http(makeEnv(), "w-token", `/worlds/${world}/export`);
  return JSON.stringify([query, search]) + (await exported.text());
}

const CRIMSON = '<urn:car> <urn:color> "crimson" .';

describe("a wrong fact", () => {
  beforeEach(async () => {
    await load(CRIMSON, "crm");
    await sparql(
      'DELETE { <urn:car> <urn:color> "crimson" } INSERT { <urn:car> <urn:color> "blue" } WHERE {}',
    );
  });

  it("is replaced everywhere by one SPARQL update", async () => {
    const seen = await visible();
    expect(seen).toContain("blue");
    expect(seen).not.toContain("crimson");
  });

  // Claim audit gap 3: a correction can't name why it was made.
  it("records no source for the correction", async () => {
    const { records } = await provenance();
    const writes = records.filter((r) => r.type === "write");
    expect(writes.some((r) => !r.source)).toBe(true);
  });

  // Claim 5: history is not auditable.
  it("can't be read back afterwards", async () => {
    expect(JSON.stringify(await provenance())).not.toContain("crimson");
    expect(await visible()).not.toContain("crimson");
  });
});

it("keeps the old value when the new one is only imported", async () => {
  await load(CRIMSON);
  await load('<urn:car> <urn:color> "blue" .');
  const seen = await visible();
  expect(seen).toContain("crimson");
  expect(seen).toContain("blue");
});

// Claim 4, and claim audit gap 1: success does not mean something was deleted.
it("deletes a fact in a named graph only when the graph is matched", async () => {
  await load('@prefix : <urn:> . :crm { :car :color "crimson" . }');
  await sparql("DELETE WHERE { <urn:car> <urn:color> ?o }");
  expect(await visible()).toContain("crimson");
  await sparql("DELETE WHERE { GRAPH ?g { <urn:car> <urn:color> ?o } }");
  expect(await visible()).not.toContain("crimson");
});
