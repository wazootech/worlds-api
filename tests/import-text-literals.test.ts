import { describe, expect, it, vi } from "vitest";
import {
  http,
  makeEnv,
  search,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

// Runs the real @wazootech/worlds-cloudflare engine. A line of a plain-text
// import is text, whatever it looks like, and is stored as it was sent.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

async function importData(data: string, contentType: string) {
  const res = await http(makeEnv(), "w-token", `/worlds/${WORLD_A}/import`, {
    method: "POST",
    body: JSON.stringify({ data, contentType }),
  });
  expect(await res.text()).toContain('"imported"');
  expect(res.status).toBe(200);
}

async function exportAs(format: string) {
  const path = `/worlds/${WORLD_A}/export?format=${encodeURIComponent(format)}`;
  return http(makeEnv(), "w-token", path);
}

/** The objects of the world, as JSON-LD values, which tell text from addresses. */
async function storedObjects() {
  const { "@graph": graphs } = await readJson<{
    "@graph": { "@graph": Record<string, unknown>[] }[];
  }>(await exportAs("application/ld+json"));
  return graphs
    .flatMap((graph) => graph["@graph"])
    .flatMap(({ "@id": _id, ...properties }) =>
      Object.values(properties).flat(),
    );
}

const LINES = [
  ["an address and more words", "https://example.com is a quokka site"],
  ["only an address", "https://example.com/quokka"],
  ["a urn and more words", "urn: is the quokka prefix"],
  ["only a urn", "urn:quokka"],
  ["a carriage return", "quokka\rsecond"],
  ["a tab", "quokka\tsecond"],
  ["backslashes", String.raw`quokka C:\new\table\u0041 \\ end\ `.trim()],
  ["quotes", `"quokka" 'said' """so"""`],
  ["other control characters", "quokka\b\f\v\u0001\u001f\u007f\u0085end"],
  ["line separators", "quokka\u2028and\u2029end"],
  ["characters outside the basic plane", "quokka \u{1F998} <b>&amp;</b>"],
] as const;

describe.each(["text/plain", "application/x-ndjson"])("%s lines", (type) => {
  it.each(LINES)("stores %s as the same text", async (_name, line) => {
    await importData(line, type);
    expect(await storedObjects()).toEqual([{ "@value": line }]);

    const { results } = await search(makeEnv(), WORLD_A, "quokka");
    expect(results.map((result) => result.content)).toEqual([line]);

    const text = await (await exportAs("text/plain")).text();
    expect(text.slice(text.indexOf("\t") + 1)).toBe(line);
  });

  it("stores the other lines of a document with an address in it", async () => {
    await importData("First\r\nhttps://example.com is a site\r\nLast", type);
    const objects = await storedObjects();
    expect(objects).toHaveLength(3);
    for (const line of ["First", "https://example.com is a site", "Last"]) {
      expect(objects).toContainEqual({ "@value": line });
    }
  });
});

describe("application/json rows", () => {
  const row = (object: string) =>
    JSON.stringify([{ subject: "urn:s", predicate: "urn:p", object }]);

  it.each(["https://example.com/a", "urn:b"])(
    "still stores %s as an address",
    async (object) => {
      await importData(row(object), "application/json");
      expect(await storedObjects()).toEqual([{ "@id": object }]);
    },
  );

  it("stores a text with line ends and other special characters", async () => {
    const object = 'one\r\ntwo\tthree \\n "four"\b\f';
    await importData(row(object), "application/json");
    expect(await storedObjects()).toEqual([{ "@value": object }]);
  });
});
