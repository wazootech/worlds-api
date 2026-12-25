import { describe, expect, it, vi } from "vitest";
import { clearSdkCache } from "@/lib/world-db";
import {
  http,
  makeEnv,
  search,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

// Runs the real @wazootech/worlds-cloudflare engine. A line belongs to the
// document it came from, so two documents must never share an item.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

type Row = {
  subject: string;
  predicate: string;
  object: string;
  graph: string;
};

/** Imports one document, as a new isolate would, and returns the counts. */
async function importText(data: string, contentType: string) {
  clearSdkCache();
  const res = await http(makeEnv(), "w-token", `/worlds/${WORLD_A}/import`, {
    method: "POST",
    body: JSON.stringify({ data, contentType }),
  });
  expect(res.status).toBe(200);
  return (await readJson<{ imported: unknown }>(res)).imported;
}

async function exported() {
  const path = `/worlds/${WORLD_A}/export?format=application/json`;
  const res = await http(makeEnv(), "w-token", path);
  expect(res.status).toBe(200);
  return (await readJson<{ quads: Row[] }>(res)).quads;
}

const distinct = (values: string[]) => new Set(values).size;

describe.each(["text/plain", "application/x-ndjson"])("%s imports", (type) => {
  it("gives each line of two documents its own item", async () => {
    await importText("Ann lives in Turin\nAnn likes tea", type);
    await importText("Bob lives in Rome\nBob likes chess", type);
    const rows = await exported();
    expect(rows.map((row) => row.object).sort()).toEqual(
      [
        "Ann lives in Turin",
        "Ann likes tea",
        "Bob lives in Rome",
        "Bob likes chess",
      ].sort(),
    );
    expect(distinct(rows.map((row) => row.subject))).toBe(4);
    expect(distinct(rows.map((row) => row.graph))).toBe(4);
  });

  it("keeps a line that two documents share apart", async () => {
    await importText("Same line\nOnly in the first", type);
    await importText("Same line\nOnly in the second", type);
    const same = (await exported()).filter((row) => row.object === "Same line");
    expect(distinct(same.map((row) => row.subject))).toBe(2);
  });

  it("keeps a line repeated inside one document", async () => {
    await importText("Again\nAgain", type);
    expect(await exported()).toHaveLength(2);
  });

  it("adds nothing when the same document is imported again", async () => {
    const document = "Ann lives in Turin\n\n  Ann likes tea  \n";
    const imported = { quads: 0, chunks: 2 };
    expect(await importText(document, type)).toEqual(imported);
    const first = await exported();
    expect(first).toHaveLength(2);
    expect(await importText(document, type)).toEqual(imported);
    expect(await exported()).toEqual(first);
  });

  it("names a line after the text of its document and its place", async () => {
    await importText("one\ntwo", type);
    const digest = "21066d108d5319ecb5a1fc4454f42ef2";
    const rows = await exported();
    expect(rows.sort((a, b) => (a.object < b.object ? -1 : 1))).toEqual(
      ["one", "two"].map((object, index) => ({
        subject: `urn:wazoo:chunk:${digest}:${index}`,
        predicate: "https://schema.org/text",
        object,
        graph: `urn:wazoo:import:${digest}:${index}`,
      })),
    );
  });

  it("finds the lines of both documents by search", async () => {
    await importText("Ann lives in Turin", type);
    await importText("Bob lives in Rome", type);
    for (const [word, text] of [
      ["Turin", "Ann lives in Turin"],
      ["Rome", "Bob lives in Rome"],
    ]) {
      const { results } = await search(makeEnv(), WORLD_A, word!);
      expect(results.map((result) => result.content)).toEqual([text]);
    }
  });
});
