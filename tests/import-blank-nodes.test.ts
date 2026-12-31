import { materializeImportQuads } from "@wazootech/worlds-sdk/quad-store";
import { describe, expect, it, vi } from "vitest";
import { clearSdkCache } from "@/lib/world-db";
import {
  db,
  http,
  makeEnv,
  sparql,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson, type ErrorBody } from "./helpers/json";

// Runs the real @wazootech/worlds-cloudflare engine. A blank node belongs to
// the document that wrote it, so two imports must never share one.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

// The real function, wrapped so that a test can count its calls.
vi.mock("@wazootech/worlds-sdk/quad-store", async (original) => {
  const real =
    await original<typeof import("@wazootech/worlds-sdk/quad-store")>();
  return {
    ...real,
    materializeImportQuads: vi.fn(real.materializeImportQuads),
  };
});

useCleanupHarness();

const post = (data: string, extra = {}, env = makeEnv()) =>
  http(env, "w-token", `/worlds/${WORLD_A}/import`, {
    method: "POST",
    body: JSON.stringify({ data, ...extra }),
  });

/** Imports one document, as a new isolate would, and returns the quad count. */
async function importDocument(data: string, contentType?: string) {
  clearSdkCache();
  const res = await post(data, { contentType });
  expect(res.status).toBe(200);
  return (await readJson<{ imported: { quads: number; chunks: number } }>(res))
    .imported;
}

async function rows(query: string) {
  const res = await sparql(makeEnv(), WORLD_A, query);
  expect(res.status).toBe(200);
  const { results } = await readJson<{
    results: { bindings: Record<string, { value: string }>[] };
  }>(res);
  return results.bindings
    .map((row) =>
      Object.values(row)
        .map((term) => term.value)
        .join(" "),
    )
    .sort();
}

const storedQuads = () =>
  (
    db.raw
      .prepare("SELECT COUNT(*) AS n FROM quads WHERE world_id = ?")
      .get(WORLD_A) as { n: number }
  ).n;

const HOMES = "SELECT ?who ?city { ?who <urn:home> ?h . ?h <urn:city> ?city }";
const ann = (home: string) => `<urn:ann> <urn:home> ${home} .`;
const bob = (home: string) => `<urn:bob> <urn:home> ${home} .`;

describe("blank nodes in imported RDF", () => {
  it("keeps the unnamed nodes of two documents apart", async () => {
    await importDocument(ann('[ <urn:city> "Turin" ]'));
    await importDocument(bob('[ <urn:city> "Rome" ]'));
    expect(await rows(HOMES)).toEqual(["urn:ann Turin", "urn:bob Rome"]);
  });

  it.each([
    undefined,
    "application/trig",
    "application/n-triples",
    "application/n-quads",
    "text/n3",
  ])("keeps a label written in two requests apart (%s)", async (type) => {
    await importDocument(`${ann("_:h")}\n_:h <urn:city> "Turin" .`, type);
    await importDocument(`${bob("_:h")}\n_:h <urn:city> "Rome" .`, type);
    expect(await rows(HOMES)).toEqual(["urn:ann Turin", "urn:bob Rome"]);
  });

  it("adds nothing when the same document is imported again", async () => {
    const document = `${ann('[ <urn:city> "Turin" ]')} _:h <urn:city> "Rome" .`;
    const imported = { quads: 3, chunks: 0 };
    expect(await importDocument(document)).toEqual(imported);
    expect(storedQuads()).toBe(3);
    expect(await importDocument(document)).toEqual(imported);
    expect(storedQuads()).toBe(3);
  });

  it("keeps an unnamed node and a written _:b1 in one document apart", async () => {
    await importDocument(
      `${ann('[ <urn:city> "Turin" ]')} _:b1 <urn:city> "Rome" .`,
    );
    expect(await rows(HOMES)).toEqual(["urn:ann Turin"]);
    expect(await rows("SELECT ?h { ?h <urn:city> ?city }")).toHaveLength(2);
  });

  it("credits both writers of an unnamed node", async () => {
    const patch = await http(makeEnv(), "w-token", `/worlds/${WORLD_A}`, {
      method: "PATCH",
      body: JSON.stringify({ provenance: true }),
    });
    expect(patch.status).toBe(200);
    for (const [data, source] of [
      ["<urn:a> <urn:knows> [] .", "first"],
      ["<urn:a> <urn:knows> [ ] .", "second"],
    ]) {
      expect((await post(data!, { source })).status).toBe(200);
    }
    const res = await http(
      makeEnv(),
      "w-token",
      `/worlds/${WORLD_A}/provenance`,
      { method: "POST", body: JSON.stringify({ subject: "urn:a" }) },
    );
    const { records } = await readJson<{
      records: { source: string; factId: string }[];
    }>(res);
    expect(records.map((record) => record.source).sort()).toEqual([
      "first",
      "second",
    ]);
    expect(new Set(records.map((record) => record.factId)).size).toBe(2);
  });
});

describe("limits of an RDF import", () => {
  it("answers 400 to text that does not parse, and stores nothing", async () => {
    await importDocument("<urn:a> <urn:b> <urn:c> .");
    const res = await post("<urn:a> <urn:b> [ .");
    expect(res.status).toBe(400);
    const { error } = await readJson<ErrorBody>(res);
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toMatch(/^Could not parse text\/turtle: ./);
    expect(storedQuads()).toBe(1);
  });

  it("stops reading a document at the quad limit", async () => {
    const env = makeEnv({ MAX_IMPORT_QUADS: "2" });
    // The end is not Turtle, so only a full read would answer 400.
    const res = await post("<urn:s> <urn:p> 1, 2, 3, 4 . §", {}, env);
    expect(res.status).toBe(413);
  });

  it("answers 413 above the quad limit, counting nested nodes", async () => {
    const env = makeEnv({ MAX_IMPORT_QUADS: "2" });
    const two = ann('[ <urn:city> "Turin" ]');
    expect((await post(two, {}, env)).status).toBe(200);
    const res = await post(`${two} <urn:x> <urn:y> [] .`, {}, env);
    expect(res.status).toBe(413);
    expect((await readJson<ErrorBody>(res)).error.code).toBe(
      "PAYLOAD_TOO_LARGE",
    );
    expect(storedQuads()).toBe(2);
  });

  it("labels only a document it accepts, so a refusal stays cheap", async () => {
    const label = vi.mocked(materializeImportQuads);
    label.mockClear();
    expect((await post("[] <urn:p> 1 . ".repeat(10_001))).status).toBe(413);
    expect(label).not.toHaveBeenCalled();
    expect((await post("[] <urn:p> 1 .")).status).toBe(200);
    expect(label).toHaveBeenCalledOnce();
  });
});
