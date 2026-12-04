import { describe, expect, it, vi } from "vitest";
import {
  db,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson, type ErrorBody } from "./helpers/json";

// Runs the real @wazootech/worlds-cloudflare engine. A JSON export must be
// something the JSON import accepts, with the same facts on the other side.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

const post = (
  data: string,
  contentType = "application/json",
  env = makeEnv(),
) =>
  http(env, "w-token", `/worlds/${WORLD_A}/import`, {
    method: "POST",
    body: JSON.stringify({ data, contentType }),
  });

async function importData(data: string, contentType?: string) {
  const res = await post(data, contentType);
  expect(await res.clone().text()).toContain('"imported"');
  expect(res.status).toBe(200);
  return (await readJson<{ imported: { quads: number } }>(res)).imported.quads;
}

async function exportAs(format: string) {
  const path = `/worlds/${WORLD_A}/export?format=${encodeURIComponent(format)}`;
  const res = await http(makeEnv(), "w-token", path);
  expect(res.status).toBe(200);
  return res.text();
}

/** The world as sorted N-Quads, with blank nodes named by first appearance. */
async function facts() {
  const lines = (await exportAs("application/n-quads")).trim().split("\n");
  const names = new Map<string, string>();
  return lines
    .sort((a, b) =>
      a.replace(/_:\S+/g, "") < b.replace(/_:\S+/g, "") ? -1 : 1,
    )
    .map((line) =>
      line.replace(/_:\S+/g, (label) => {
        if (!names.has(label)) names.set(label, `_:n${names.size}`);
        return names.get(label)!;
      }),
    );
}

const emptyWorld = () =>
  db.raw.prepare("DELETE FROM quads WHERE world_id = ?").run(WORLD_A);

const storedQuads = () =>
  (
    db.raw
      .prepare("SELECT COUNT(*) AS n FROM quads WHERE world_id = ?")
      .get(WORLD_A) as { n: number }
  ).n;

const row = (subject: string, predicate: string, object: string) => ({
  subject,
  predicate,
  object,
});

const FACTS = [
  "<urn:ann> <urn:home> _:h .",
  '_:h <urn:city> "Turin" .',
  '<urn:ann> <urn:note> "a \\"quoted\\" note" _:h .',
  "<urn:ann> <urn:knows> <https://example.org/bob> <urn:g> .",
].join("\n");

describe("a JSON export that is imported again", () => {
  it("gives the same facts, with blank nodes still joined", async () => {
    await importData(FACTS, "application/n-quads");
    const before = await facts();
    const exported = await exportAs("application/json");
    emptyWorld();
    expect(await importData(exported)).toBe(4);
    expect(await facts()).toEqual(before);
  });

  it("is accepted when the world was empty", async () => {
    expect(await importData(await exportAs("application/json"))).toBe(0);
  });
});

describe("blank nodes in JSON rows", () => {
  const home = (who: string, city: string) =>
    JSON.stringify([row(who, "urn:home", "_:h"), row("_:h", "urn:city", city)]);

  it("are kept apart between two imports", async () => {
    await importData(home("urn:ann", "Turin"));
    await importData(home("urn:bob", "Rome"));
    expect(await facts()).toEqual([
      '_:n0 <urn:city> "Rome" .',
      '_:n1 <urn:city> "Turin" .',
      "<urn:ann> <urn:home> _:n1 .",
      "<urn:bob> <urn:home> _:n0 .",
    ]);
  });

  it("may have labels with other letters and dots", async () => {
    const rows = [
      row("_:é.1-日", "urn:p", "_:a_b"),
      row("urn:s", "urn:p", "_:é.1-日"),
    ];
    await importData(JSON.stringify(rows));
    expect(await facts()).toEqual([
      "_:n0 <urn:p> _:n1 .",
      "<urn:s> <urn:p> _:n0 .",
    ]);
  });

  it("add nothing when the same rows are imported again", async () => {
    await importData(home("urn:ann", "Turin"));
    await importData(home("urn:ann", "Turin"));
    expect(storedQuads()).toBe(2);
  });

  it.each(["_: is a face", "_:", "_:a b", "see _:b", "_:a> <urn:x", "_:b."])(
    "are not seen in the text %s",
    async (text) => {
      await importData(JSON.stringify([row("urn:s", "urn:p", text)]));
      const { quads } = JSON.parse(await exportAs("application/json"));
      expect(quads).toEqual([row("urn:s", "urn:p", text)]);
      expect((await exportAs("application/n-quads")).trim()).toBe(
        `<urn:s> <urn:p> ${JSON.stringify(text)} .`,
      );
    },
  );
});

describe("JSON rows that cannot be imported", () => {
  const good = row("urn:s", "urn:p", "o");

  it.each([
    ["text that is not JSON", "[{", /JSON/],
    ["a single row", JSON.stringify(good), /array of rows/],
    ["null", "null", /array of rows/],
    ["a row that is null", JSON.stringify([null]), /Row 1/],
    [
      "a row without an object",
      JSON.stringify([good, { subject: "urn:s", predicate: "urn:p" }]),
      /Row 2.*object/,
    ],
    [
      "an object that is a number",
      JSON.stringify([{ ...good, object: 5 }]),
      /Row 1.*object/,
    ],
    [
      "an empty subject",
      JSON.stringify([{ ...good, subject: "" }]),
      /Row 1.*subject/,
    ],
    [
      "a blank node as predicate",
      JSON.stringify([{ ...good, predicate: "_:p" }]),
      /Row 1.*predicate/,
    ],
    [
      "a subject with a broken label",
      JSON.stringify([{ ...good, subject: "_:a b" }]),
      /Row 1.*subject/,
    ],
    [
      "a graph that is a number",
      JSON.stringify([{ ...good, graph: 5 }]),
      /Row 1.*graph/,
    ],
    [
      "an address with a space",
      JSON.stringify([{ ...good, subject: "urn:a b" }]),
      /./,
    ],
  ])("answers 400 to %s, and stores nothing", async (_name, data, message) => {
    const res = await post(data);
    expect(res.status).toBe(400);
    const { error } = await readJson<ErrorBody>(res);
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toMatch(message);
    expect(storedQuads()).toBe(0);
  });

  it("treats a null or empty graph as the default graph", async () => {
    await importData(JSON.stringify([{ ...good, graph: null }]));
    await importData(JSON.stringify([{ ...good, graph: "" }]));
    expect(await facts()).toEqual(['<urn:s> <urn:p> "o" .']);
  });

  it("answers 413 above the row limit, in both shapes", async () => {
    const env = makeEnv({ MAX_IMPORT_QUADS: "1" });
    for (const data of [[good, good], { quads: [good, good] }]) {
      const res = await post(JSON.stringify(data), undefined, env);
      expect(res.status).toBe(413);
    }
    expect(storedQuads()).toBe(0);
  });
});
