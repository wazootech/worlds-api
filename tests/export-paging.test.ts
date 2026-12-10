import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseTurtleQuads } from "@wazootech/sparql-engine";
import {
  exportWorld,
  FORMATS,
  importData,
  jsonLdStatements,
  pages,
  sdkQuads,
  WHOLE,
} from "./helpers/export-harness";
import { useUsageDb } from "./helpers/world-usage-harness";

// Runs the real @wazootech/worlds-cloudflare engine on SQLite.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useUsageDb();

// Five quads; the last two are text chunks (schema:text) for text/plain.
const FIVE = `
<urn:s1> <urn:p> "a" .
<urn:s2> <urn:p> "b" .
<urn:s3> <urn:p> "c" .
<urn:c1> <http://schema.org/text> "chunk one" .
<urn:c2> <http://schema.org/text> "chunk two" .`;
const SUBJECTS = ["urn:s1", "urn:s2", "urn:s3", "urn:c1", "urn:c2"];

const subjectsIn = (text: string) =>
  SUBJECTS.filter((subject) => text.includes(subject));

describe("export paging applies to every format (#103)", () => {
  beforeEach(() => importData(FIVE));

  it.each(FORMATS)("pages %s without a gap or a repeat", async (format) => {
    const texts = await pages(format, 2);
    const expected = format === "text/plain" ? SUBJECTS.slice(3) : SUBJECTS;
    expect(texts).toHaveLength(Math.ceil(expected.length / 2));
    expect(texts.flatMap(subjectsIn).sort()).toEqual([...expected].sort());
  });

  it("keeps the order in which the SDK reads the world", async () => {
    const order = (await sdkQuads()).map((quad) => quad.subject.value);
    const texts = await pages("application/json", 1);
    expect(texts.flatMap(subjectsIn)).toEqual(order);
  });

  it.each(FORMATS.slice(2))("returns all of %s without a limit", async (f) => {
    const res = await exportWorld(f);
    expect(res.headers.get("X-Next-Offset")).toBeNull();
    expect(res.headers.get("Content-Type")).toBe(f);
    expect(subjectsIn(await res.text())).toEqual(SUBJECTS);
  });

  it("pages application/json with nextOffset in the body and the header", async () => {
    const res = await exportWorld("application/json", "limit=3");
    expect(res.headers.get("X-Next-Offset")).toBe("3");
    const body = (await res.json()) as { quads: unknown[] };
    expect(body).toMatchObject({ nextOffset: 3 });
    expect(body.quads).toHaveLength(3);
    const last = await exportWorld("application/json", "limit=3&offset=3");
    expect(last.headers.get("X-Next-Offset")).toBeNull();
    expect(await last.json()).not.toHaveProperty("nextOffset");
  });

  it("counts only text chunks in text/plain offsets", async () => {
    const texts = await pages("text/plain", 1);
    expect(texts.sort()).toEqual(["urn:c1\tchunk one", "urn:c2\tchunk two"]);
  });

  it.each([
    ["the end", "offset=5"],
    ["any world", "offset=9007199254740991&limit=9007199254740991"],
    ["any integer column", "offset=1e300"],
  ])("returns an empty page for an offset past %s", async (_, query) => {
    const res = await exportWorld("application/json", query);
    expect(await res.json()).toEqual({ quads: [] });
  });

  for (const [query, message] of [
    ["limit=0", "limit"],
    ["limit=abc", "limit"],
    ["offset=-1", "offset"],
    ["offset=1.5", "offset"],
  ]) {
    it(`rejects ${query} with 400`, async () => {
      const res = await exportWorld("application/json", query);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { message: string } };
      expect(body.error.message).toContain(message);
    });
  }

  it("rejects an unknown format with 400", async () => {
    const res = await exportWorld("text/csv");
    expect(res.status).toBe(400);
  });
});

describe("export writes what the SDK reads", () => {
  const VARIED = `
<urn:a> <urn:p> "plain" .
<urn:a> <urn:p> "plain"@en-GB .
<urn:a> <urn:p> "ltr"@en--ltr .
<urn:a> <urn:p> "plain"^^<urn:own-type> .
<urn:a> <urn:p> "1"^^<http://www.w3.org/2001/XMLSchema#integer> .
<urn:a> <urn:p> "" .
<urn:a> <urn:p> "quote \\" tab \\t line\\nnext \\\\ \\u0001 \\U0001F9AB \\u6F22" .
<urn:a> <urn:p> <urn:b> .
<urn:a> <urn:p> _:x .
_:x <urn:q> <http://example.org/\\u00E9> .
<urn:a> <urn:p> "in a graph" <urn:g> .
_:x <http://schema.org/text> "in a blank graph" _:g .
<urn:a> <http://schema.org/text> "words" .
<urn:a> <http://schema.org/text> "words" <urn:g> .`;

  it.each([
    ["application/n-quads", ""],
    ["text/turtle", ""],
    ["application/trig", WHOLE],
  ])("as %s", async (format, query) => {
    await importData(VARIED);
    const expected = await sdkQuads();
    expect(expected).toHaveLength(14);
    const parsed = parseTurtleQuads(
      await (await exportWorld(format, query)).text(),
    );
    // Directions are stored since worlds-cloudflare 0.15.16, so both keep them.
    expect(parsed).toHaveLength(expected.length);
    for (const quad of expected) {
      expect(parsed.filter((other) => quad.equals(other))).toHaveLength(1);
    }
  });

  it("as JSON, JSON-LD and text", async () => {
    await importData(VARIED);
    const read = async (f: string) => (await exportWorld(f, WHOLE)).text();
    const quads = await sdkQuads();
    const label = (term: { termType: string; value: string }) =>
      term.termType === "BlankNode" ? `_:${term.value}` : term.value;
    expect(
      JSON.parse(await read("application/json")).quads.map((row: any) => [
        row.subject,
        row.predicate,
        row.object,
        row.graph ?? "",
      ]),
    ).toEqual(
      quads.map((q) => [q.subject, q.predicate, q.object, q.graph].map(label)),
    );
    expect(jsonLdStatements(await read("application/ld+json"))).toHaveLength(
      14,
    );
    expect((await read("text/plain")).split("\n")).toEqual(
      quads
        .filter((q) => q.predicate.value === "http://schema.org/text")
        .map((q) => `${label(q.subject)}\t${q.object.value}`),
    );
  });
});
