import { describe, expect, it, vi } from "vitest";
import { fromBindings } from "@/env";
import { LIMITS, sparqlMaxResponseBytes } from "@/lib/abuse";
import { ResponseSize } from "@/routes/sparql/response-size";
import {
  http,
  makeEnv,
  sparql,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson, type ErrorBody } from "./helpers/json";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

const run = (query: string, maxBytes?: number, maxResults?: number) =>
  sparql(
    makeEnv({
      SPARQL_MAX_RESPONSE_BYTES: maxBytes?.toString(),
      SPARQL_MAX_RESULTS: maxResults?.toString(),
    }),
    WORLD_A,
    `PREFIX : <urn:> ${query}`,
  );

async function load(data: string) {
  const res = await http(makeEnv(), "w-token", `/worlds/${WORLD_A}/import`, {
    method: "POST",
    body: JSON.stringify({ data }),
  });
  expect(res.status).toBe(200);
}

async function bodyOf(res: Response) {
  expect(res.status).toBe(200);
  return new Uint8Array(await res.arrayBuffer());
}

async function expectTooLarge(res: Response, limit: number) {
  expect(res.status).toBe(400);
  const { error } = await readJson<ErrorBody>(res);
  expect(error.code).toBe("QUERY_TOO_LARGE");
  expect(error.message).toContain(`limit of ${limit} bytes`);
}

/** A result of exactly the limit is answered whole; one byte less is refused. */
async function expectExactLimit(query: string, maxResults?: number) {
  const body = await bodyOf(await run(query, undefined, maxResults));
  const atLimit = await run(query, body.length, maxResults);
  expect(await bodyOf(atLimit)).toEqual(body);
  await expectTooLarge(
    await run(query, body.length - 1, maxResults),
    body.length - 1,
  );
  return body.length;
}

describe("size limit for SPARQL results", () => {
  it.each([
    ["plain text", "plain text"],
    ["two-byte characters", "éßж"],
    ["three-byte characters", "漢字 ￿"],
    ["four-byte characters", "\u{1f600}\u{10ffff}"],
    ["quotes and backslashes", String.raw`\"a\" \\ b`],
    ["control characters", String.raw`\n\r\t\b\f`],
    ["other control characters", String.raw`\u0001\u001f\u007f\u0080`],
  ])("counts the bytes of the body: %s", async (_, text) => {
    await load(`<urn:s> <urn:p> "${text}" .`);
    await expectExactLimit("SELECT ?o { ?s :p ?o }");
  });

  it("counts names, datatypes, languages, blank nodes and unbound cells", async () => {
    await load(`<urn:s> <urn:p> 1, "hi"@en-GB, [ <urn:q> true ], <urn:o> .`);
    await expectExactLimit(
      'SELECT * { ?subject :p ?o OPTIONAL { ?o :q ?nested } BIND("é" AS ?é) }',
    );
  });

  it("counts nested triple terms", async () => {
    await load("<urn:s> <urn:p> 1 .");
    const size = await expectExactLimit(
      `SELECT ?t { ?s :p ?o BIND(<<( :a :b <<( :c :d "\u00e9\\n"@en )>> )>> AS ?t) }`,
    );
    expect(size).toBeGreaterThan(200);
  });

  it.each(["\ud800", "a\udc00b", "\ud800\ud83d\ude00", "\u0000\u001f\u007f"])(
    "counts what JSON writes for unusual text (%#)",
    (text) => {
      const value = {
        [text]: [text, null, 1.5, true, {}, [], { gone: undefined }],
      };
      const bytes = new TextEncoder().encode(JSON.stringify(value)).length;
      expect(() => new ResponseSize(bytes).add(value)).not.toThrow();
      expect(() => new ResponseSize(bytes - 1).add(value)).toThrow(
        `limit of ${bytes - 1} bytes`,
      );
    },
  );

  it("counts many small cells, and a result without rows", async () => {
    await load(
      Array.from({ length: 50 }, (_, i) => `<urn:s${i}> <urn:p> ${i} .`).join(
        "\n",
      ),
    );
    await expectExactLimit("SELECT * { ?s ?p ?o }");
    await expectExactLimit("SELECT ?s ?p { ?s :none ?p }");
  });

  it("counts a large value again in every row that repeats it", async () => {
    const text = "x".repeat(10_000);
    await load(
      `<urn:big> <urn:text> "${text}" . ` +
        Array.from({ length: 20 }, (_, i) => `<urn:s${i}> <urn:p> 1 .`).join(
          " ",
        ),
    );
    const query = "SELECT ?t { ?s :p ?o . :big :text ?t }";
    expect(await expectExactLimit(query)).toBeGreaterThan(200_000);
    await expectTooLarge(await run(query, 100_000), 100_000);
  });

  it("counts only the rows that SPARQL_MAX_RESULTS keeps", async () => {
    await load(
      Array.from({ length: 20 }, (_, i) => `<urn:s${i}> <urn:p> 1 .`).join(" "),
    );
    const all = await expectExactLimit("SELECT ?s { ?s :p ?o }");
    const cut = await expectExactLimit("SELECT ?s { ?s :p ?o }", 5);
    expect(cut).toBeLessThan(all);
  });

  it("never refuses an update, whose answer has no rows", async () => {
    const res = await run("INSERT DATA { :new :p 1 }", 1);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const ask = await run("ASK { :new :p 1 }", 1);
    expect(await readJson<{ boolean: boolean }>(ask)).toMatchObject({
      boolean: true,
    });
  });
});

describe("SPARQL_MAX_RESPONSE_BYTES", () => {
  const read = (value?: unknown) =>
    sparqlMaxResponseBytes(fromBindings({ SPARQL_MAX_RESPONSE_BYTES: value }));

  it("is read from the Worker's variables", () => {
    expect(read("250")).toBe(250);
  });

  it.each([undefined, "", "0", 0, "-1", "none", "Infinity"])(
    "keeps the default when it is not a positive number: %s",
    (value) => {
      expect(LIMITS.sparqlMaxResponseBytes).toBe(5 * 1024 * 1024);
      expect(read(value)).toBe(5 * 1024 * 1024);
    },
  );
});
