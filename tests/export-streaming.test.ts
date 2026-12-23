import { describe, expect, it, vi } from "vitest";
import { parseTurtleQuads } from "@wazootech/sparql-engine";
import { INCOMPLETE } from "@/routes/import-export/export-stream";
import {
  exportWorld,
  FORMATS,
  importData,
  jsonLdStatements,
  pages,
  sdkQuads,
  storeQuads,
  watchedEnv,
  WHOLE,
} from "./helpers/export-harness";
import {
  call,
  db,
  flush,
  storedUsage,
  useUsageDb,
  WORLD,
} from "./helpers/world-usage-harness";

// Runs the real @wazootech/worlds-cloudflare engine on SQLite.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

useUsageDb();

const LONG = 150_000;
/** The text that one read may return, and some room for the other columns. */
const MOST = 1_010_000;

/** Stores 24 text chunks about one blank node, 3.6 MB in all. */
const storeLongValues = (graph: (i: number) => string = () => "") =>
  storeQuads(
    Array.from({ length: 24 }, (_, i) => ({
      s: "_:all",
      p: "http://schema.org/text",
      o: `${i}:`.padEnd(LONG, "x"),
      g: graph(i),
    })),
  );
const inGraphs = (i: number) => ["", "urn:g", "_:all"][i % 3]!;

/** The numbers with which the long values in a text start, in order. */
const numbers = (text: string) =>
  (text.match(/\d+(?=:xxx)/g) ?? []).map(Number).sort((a, b) => a - b);
const ALL = Array.from({ length: 24 }, (_, i) => i);

describe("an export of long values", () => {
  it.each(FORMATS)("reads %s in bounded parts", async (format) => {
    await storeLongValues();
    for (const query of ["limit=1", "limit=1&offset=23", "limit=20", WHOLE]) {
      const { env, reads } = watchedEnv();
      const text = await (await exportWorld(format, query, env)).text();
      expect(numbers(text)).toHaveLength(
        query === WHOLE ? 24 : query === "limit=20" ? 20 : 1,
      );
      expect(reads.length).toBeGreaterThan(1);
      expect(Math.max(...reads.map((read) => read.chars))).toBeLessThan(MOST);
    }
  });

  it.each(FORMATS)("does not cut a page of %s short", async (format) => {
    await storeLongValues();
    const texts = await pages(format, 10);
    expect(texts.map((text) => numbers(text).length)).toEqual([10, 10, 4]);
    expect(numbers(texts.join("\n"))).toEqual(ALL);
  });

  it("keeps blank nodes and graphs one across parts", async () => {
    await storeLongValues(inGraphs);
    const expected = await sdkQuads();
    for (const format of FORMATS.slice(4, 6)) {
      const text = await (await exportWorld(format)).text();
      const parsed = parseTurtleQuads(text);
      expect(parsed).toHaveLength(24);
      for (const quad of expected) {
        expect(parsed.some((other) => quad.equals(other))).toBe(true);
      }
    }
  });

  it("writes one default graph in JSON-LD", async () => {
    await storeLongValues(inGraphs);
    const text = await (await exportWorld("application/ld+json")).text();
    const graphs = JSON.parse(text)["@graph"] as Array<{ "@id"?: string }>;
    expect(graphs.filter((graph) => !graph["@id"])).toHaveLength(1);
    expect(new Set(graphs.map((graph) => graph["@id"])).size).toBe(3);
    expect(new Set(jsonLdStatements(text)).size).toBe(24);
  });

  it("writes JSON-LD without a default graph", async () => {
    await storeLongValues(() => "urn:g");
    const text = await (await exportWorld("application/ld+json")).text();
    expect(numbers(text)).toEqual(ALL);
    expect(jsonLdStatements(text)).toHaveLength(24);
  });

  it("refuses N-Triples before the body when a later part has a graph", async () => {
    await storeLongValues();
    // The highest ID, so that only the last part holds the named graph.
    db.raw.exec(`UPDATE quads SET g = 'urn:g', g_type = 'NamedNode'
      WHERE quad_id = (SELECT max(quad_id) FROM quads)`);
    const whole = await exportWorld("application/n-triples");
    expect(whole.status).toBe(400);
    const { error } = (await whole.json()) as { error: Record<string, string> };
    expect(error.code).toBe("UNSUPPORTED_FORMAT");
    expect(error.message).toContain("(urn:g)");
    const page = await exportWorld("application/n-triples", "limit=23");
    expect(numbers(await page.text())).toHaveLength(23);
  });
});

it("names N-Quads when a world with imported text is exported as N-Triples", async () => {
  await importData("Basalt columns", "text/plain");
  const refused = await exportWorld("application/n-triples");
  expect(refused.status).toBe(400);
  expect(await refused.text()).toContain("Use 'application/n-quads'");
  const quads = await exportWorld("application/n-quads");
  expect(await quads.text()).toContain("Basalt columns");
});

describe("a part of an export", () => {
  it.each(FORMATS)("that can't be read marks %s incomplete", async (format) => {
    await storeLongValues();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = watchedEnv(6);
    const res = await exportWorld(format, WHOLE, env);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    let text = "";
    const readAll = async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        text += new TextDecoder().decode(value);
      }
    };
    await expect(readAll()).rejects.toThrow("D1 went away");
    expect(log).toHaveBeenCalledOnce();
    expect(numbers(text).length).toBeGreaterThan(0);
    expect(text.endsWith(INCOMPLETE)).toBe(true);
    if (format.includes("json")) expect(() => JSON.parse(text)).toThrow();
    else if (format !== "text/plain") {
      const complete = text.slice(0, -INCOMPLETE.length);
      expect(parseTurtleQuads(complete)).toHaveLength(numbers(text).length);
      expect(() => parseTurtleQuads(text)).toThrow();
    }
  });

  it("that can't be read at the start is an error response", async () => {
    await storeLongValues();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { env } = watchedEnv(1);
    expect((await exportWorld("text/turtle", "", env)).status).toBe(500);
  });

  it("is read only when the client takes it, and then counted", async () => {
    await storeLongValues();
    const { env, reads } = watchedEnv();
    const res = await exportWorld("application/n-quads", "", env);
    const reader = res.body!.getReader();
    await reader.read();
    expect(reads).toHaveLength(2); // the lengths, and the text of the first part
    await reader.cancel();
    expect(reads).toHaveLength(2);
    await flush();
    expect(storedUsage()[0]!.at(-1)).toBe(reads[1]!.rows);
  });

  it("skips quads that were deleted, and goes on", async () => {
    await storeLongValues();
    const res = await exportWorld("application/n-quads");
    const reader = res.body!.getReader();
    let text = new TextDecoder().decode((await reader.read()).value);
    const remaining = 24 - numbers(text).length;
    db.raw.exec(`DELETE FROM quads
      WHERE quad_id = (SELECT max(quad_id) FROM quads)`);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect(numbers(text)).toHaveLength(24 - 1);
    expect(remaining).toBeGreaterThan(1);
  });
});

it("an export of many quads is whole, in order, and counted once", async () => {
  for (let i = 0; i < 12_000; i += 4000) {
    const lines = Array.from({ length: 4000 }, (_, j) => {
      return `<urn:s${i + j}> <urn:p> "${i + j}" ${j % 2 ? "<urn:g>" : ""} .`;
    });
    await importData(lines.join("\n"));
  }
  const order = (await sdkQuads()).map((quad) => quad.subject.value);
  expect(order).toHaveLength(12_000);
  for (const [query, from, to] of [
    [WHOLE, 0, 12_000],
    ["limit=7000&offset=3000", 3000, 10_000],
    ["limit=7000&offset=5000", 5000, 12_000],
  ] as const) {
    const res = await exportWorld("application/json", query);
    const next = to < 12_000 ? to : undefined;
    expect(res.headers.get("X-Next-Offset")).toBe(next ? String(next) : null);
    const body = (await res.json()) as any;
    expect(body.nextOffset).toBe(next);
    expect(body.quads.map((quad: any) => quad.subject)).toEqual(
      order.slice(from, to),
    );
  }
  const jsonLd = await exportWorld("application/ld+json");
  expect(new Set(jsonLdStatements(await jsonLd.text())).size).toBe(12_000);
  await flush();
  expect(storedUsage()[0]!.at(-1)).toBe(12_000 + 7000 + 7000 + 12_000);
});

it("a small export reads no other world's quads", async () => {
  await importData('<urn:mine> <http://schema.org/text> "mine" .');
  db.raw.exec(`INSERT INTO quads (quad_id, s, s_type, p, o, o_type, o_datatype,
    o_lang, g, g_type, derived, world_id) SELECT quad_id || 'z', 'urn:theirs',
    s_type, p, o, o_type, o_datatype, o_lang, g, g_type, derived, 'w_other'
    FROM quads`);
  for (const format of FORMATS) {
    const res = await call(
      `/worlds/${WORLD}/export?format=${encodeURIComponent(format)}`,
      "ns-key",
    );
    const text = await res.text();
    expect(text).toContain("urn:mine");
    expect(text).not.toContain("urn:theirs");
  }
});
