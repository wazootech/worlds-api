import { describe, expect, it, vi } from "vitest";
import {
  exportWorld,
  importData,
  pages,
  storeQuads,
  watchedEnv,
  WHOLE,
} from "./helpers/export-harness";
import {
  db,
  flush,
  storedUsage,
  useUsageDb,
} from "./helpers/world-usage-harness";

// Runs the real @wazootech/worlds-cloudflare engine on SQLite.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

useUsageDb();

const HTTP = "http://schema.org/text";
const HTTPS = "https://schema.org/text";

const text = async (query = "") =>
  (await exportWorld("text/plain", query)).text();
const lines = async (query = "") => (await text(query)).split("\n");

/** Stores facts whose IDs sort like the array, for up to 126 of them. */
const store = (facts: Array<[p: string, name: string, g?: string]>) =>
  storeQuads(facts.map(([p, o, g]) => ({ s: `urn:${o}`, p, o, g })));

/** Texts under both predicates, mixed, with other facts between them. */
const MIXED: Array<[string, string]> = [
  [HTTPS, "new1"],
  [HTTP, "old1"],
  ["urn:p", "other1"],
  [HTTP, "old2"],
  [HTTPS, "new2"],
  [HTTPS, "new3"],
  ["urn:p", "other2"],
  [HTTP, "old3"],
];
const line = (name: string) => `urn:${name}\t${name}`;
const OLD = ["old1", "old2", "old3"].map(line);
const ALL = [...OLD, ...["new1", "new2", "new3"].map(line)];

describe("text/plain export of both schema.org addresses (#387)", () => {
  it.each([HTTP, HTTPS])("returns imported text under %s", async (p) => {
    await importData(`<urn:a> <${p}> "words" .\n<urn:a> <urn:p> "no" .`);
    expect(await text()).toBe("urn:a\twords");
  });

  it("returns the http text first, each in the order of the IDs", async () => {
    await store(MIXED);
    const res = await exportWorld("text/plain");
    expect(res.headers.get("X-Next-Offset")).toBeNull();
    expect((await res.text()).split("\n")).toEqual(ALL);
    await flush();
    expect(storedUsage()[0]!.at(-1)).toBe(ALL.length);
  });

  it.each([1, 2, 3, 4, 5, 6, 7])(
    "pages by %i without a gap or a repeat",
    async (limit) => {
      await store(MIXED);
      const texts = await pages("text/plain", limit);
      expect(texts).toHaveLength(Math.ceil(ALL.length / limit));
      expect(texts.flatMap((page) => page.split("\n"))).toEqual(ALL);
    },
  );

  it("returns an empty page for an offset past the end", async () => {
    await store(MIXED);
    expect(await text("offset=6")).toBe("");
    expect(await text("offset=100")).toBe("");
  });

  // Before #387 an offset counted only the http text.
  it.each([1, 2, 3])("goes on where offset %i did before", async (offset) => {
    await store(MIXED);
    const rest = await lines(`offset=${offset}`);
    expect(rest).toEqual(ALL.slice(offset));
    expect(rest.slice(0, OLD.length - offset)).toEqual(OLD.slice(offset));
  });
});

describe("the same text under both addresses", () => {
  it("comes out once, on every page size", async () => {
    await store([
      [HTTPS, "both1"],
      [HTTP, "both1"],
      [HTTPS, "new"],
      [HTTP, "both2"],
      [HTTPS, "both2"],
      [HTTPS, "last"],
    ]);
    const expected = ["both1", "both2", "new", "last"].map(line);
    expect(await lines()).toEqual(expected);
    for (const limit of [1, 2, 3, 4]) {
      const texts = await pages("text/plain", limit);
      expect(texts.flatMap((page) => page.split("\n"))).toEqual(expected);
    }
  });

  it("comes out once when the graphs differ, which a line can't show", async () => {
    await store([
      [HTTPS, "a", "urn:g"],
      [HTTP, "a"],
    ]);
    expect(await lines()).toEqual([line("a")]);
  });

  it("comes out twice from two graphs with one address, as before", async () => {
    for (const p of [HTTP, HTTPS]) {
      await store([
        [p, "a"],
        [p, "a", "urn:g"],
      ]);
      expect(await lines()).toEqual([line("a"), line("a")]);
      db.raw.exec("DELETE FROM quads");
    }
  });

  it("keeps another text, and the same text of another subject", async () => {
    await storeQuads([
      { s: "urn:a", p: HTTP, o: "one" },
      { s: "urn:a", p: HTTPS, o: "two" },
      { s: "urn:b", p: HTTPS, o: "one" },
      { s: "_:urn:a", p: HTTPS, o: "one" },
    ]);
    expect(await lines()).toEqual([
      "urn:a\tone",
      "urn:a\ttwo",
      "urn:b\tone",
      "_:urn:a\tone",
    ]);
  });

  it("doesn't look at other worlds", async () => {
    await store([
      [HTTPS, "a"],
      [HTTP, "a"],
    ]);
    db.raw.exec(`UPDATE quads SET world_id = 'w_other' WHERE p = '${HTTP}'`);
    expect(await lines()).toEqual([line("a")]);
  });

  it("isn't left out for an inferred fact that is left out too", async () => {
    await store([
      [HTTPS, "a"],
      [HTTP, "a"],
    ]);
    db.raw.exec(`UPDATE quads SET derived = 1 WHERE p = '${HTTP}'`);
    expect(await lines()).toEqual([line("a")]);
    expect(await lines("includeInferred=true")).toEqual([line("a")]);
  });
});

describe("text that takes several reads", () => {
  const LONG = 150_000;
  /** 24 long texts, http and https in turn, 3.6 MB in all. */
  const storeLong = (address: (i: number) => string) =>
    storeQuads(
      Array.from({ length: 24 }, (_, i) => ({
        s: `urn:${i}`,
        p: address(i),
        o: `${i}:`.padEnd(LONG, "x"),
      })),
    );
  const numbers = (body: string) =>
    (body.match(/\d+(?=:xxx)/g) ?? []).map(Number);
  const EVEN = Array.from({ length: 12 }, (_, i) => 2 * i);
  const MIXED_LONG = [...EVEN, ...EVEN.map((i) => i + 1)];

  it("is whole, once, in order and in bounded reads", async () => {
    await storeLong((i) => (i % 2 ? HTTPS : HTTP));
    const { env, reads } = watchedEnv();
    const res = await exportWorld("text/plain", WHOLE, env);
    expect(numbers(await res.text())).toEqual(MIXED_LONG);
    expect(Math.max(...reads.map((read) => read.chars))).toBeLessThan(
      1_010_000,
    );
  });

  it.each([7, 10, 12, 20, 24])("pages by %i", async (limit) => {
    await storeLong((i) => (i % 2 ? HTTPS : HTTP));
    const texts = await pages("text/plain", limit);
    expect(texts.flatMap(numbers)).toEqual(MIXED_LONG);
    expect(texts).toHaveLength(Math.ceil(24 / limit));
  });

  it.each([HTTP, HTTPS])("ends at the last text under %s", async (address) => {
    await storeLong(() => address);
    for (const limit of [12, 24]) {
      const texts = await pages("text/plain", limit);
      expect(texts.map((page) => numbers(page).length)).toEqual(
        Array(24 / limit).fill(limit),
      );
    }
  });
});

it("reads the world by its key, without sorting", async () => {
  await store([...MIXED, [HTTPS, "old1"]]);
  const spy = vi.spyOn(db, "prepare");
  await text("offset=4&limit=1");
  const reads = spy.mock.calls
    .map(([sql]) => sql)
    .filter((sql) => /FROM quads WHERE world_id = \? AND \+p/.test(sql));
  spy.mockRestore();
  expect(reads.length).toBeGreaterThanOrEqual(3);
  for (const sql of reads) {
    const steps = db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{
      detail: string;
    }>;
    const [first, ...others] = steps.map(({ detail }) => detail);
    expect(first).toMatch(/^SEARCH quads USING .*INDEX.* \(world_id=\?\)$/);
    // The look for the same text under http finds it by subject and text.
    for (const step of others.filter((step) => !/^CORRELATED/.test(step))) {
      expect(step).toMatch(
        /^SEARCH twin USING .*INDEX .*\((?=.*\bs=\?)(?=.*\bo=\?)/,
      );
    }
  }
});

it.each([
  ["limit=2", 0],
  ["offset=1", 0],
  ["offset=4", 1],
])("for %s counts the http text %i times", async (query, times) => {
  await store(MIXED);
  const spy = vi.spyOn(db, "prepare");
  await text(query);
  const counts = spy.mock.calls.filter(([sql]) =>
    /^SELECT count\(\*\) AS count FROM quads/.test(sql),
  );
  spy.mockRestore();
  expect(counts).toHaveLength(times);
});
