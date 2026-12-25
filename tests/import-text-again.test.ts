import { beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "@/lib/crypto";
import { clearSdkCache } from "@/lib/world-db";
import {
  addWorld,
  db,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";
import {
  asked,
  connect,
  openTestStore,
  other,
  outage,
  placeWorld,
  rowsIn,
  useConnectedDatabase,
} from "./helpers/connected-database";
import { readJson } from "./helpers/json";

vi.mock("@/lib/fact-store/connected", () => ({
  openConnectedStore: (env: any, id: string) => openTestStore(env, id),
}));
// Runs the real @wazootech/worlds-cloudflare engine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
useCleanupHarness();
useConnectedDatabase();

const HTTP = "http://schema.org/text";
const HTTPS = "https://schema.org/text";
const TEXT =
  'Ann lives in Turin\n\n  She said "ciao" \\ left\nhttp://a.example';
const LINES = [
  "Ann lives in Turin",
  'She said "ciao" \\ left',
  "http://a.example",
];

/** WORLD_A is in our database, WORLD_B in a connected one. */
beforeEach(async () => {
  db.raw.exec("DELETE FROM world_storage; DELETE FROM world_inference");
  connect();
  await addWorld(WORLD_B, "ns-1");
  placeWorld(WORLD_B);
});

async function send(world: string, data: string, contentType = "text/plain") {
  const res = await http(makeEnv(), "w-token", `/worlds/${world}/import`, {
    method: "POST",
    body: JSON.stringify({ data, contentType }),
  });
  expect(res.status).toBe(200);
  return (await readJson<{ imported: unknown }>(res)).imported;
}

/** The facts of a text, as imports stored them before #387. */
async function oldFacts(text = TEXT, lines = LINES) {
  const name = (await sha256Hex(text)).slice(0, 32);
  return lines.map(
    (line, i) =>
      `<urn:wazoo:chunk:${name}:${i}> <${HTTP}> ${JSON.stringify(line)} <urn:wazoo:import:${name}:${i}> .`,
  );
}
const sendOld = async (world: string, facts?: string[]) =>
  send(world, (facts ?? (await oldFacts())).join("\n"), "application/n-quads");

/** The address and the text of each fact, sorted by text. */
async function stored(world: string) {
  const path = `/worlds/${world}/export?format=application/json`;
  const res = await http(makeEnv(), "w-token", path);
  const { quads } = await readJson<{
    quads: Array<{ predicate: string; object: string }>;
  }>(res);
  return quads
    .map(({ predicate, object }) => [predicate, object])
    .sort(([, a], [, b]) => LINES.indexOf(a!) - LINES.indexOf(b!));
}
const under = (address: string) => LINES.map((line) => [address, line]);
const factsOf = (world: string) => (world === WORLD_A ? db : other) as any;

describe.each([
  ["our database", WORLD_A],
  ["a connected database", WORLD_B],
])("the same text again in %s", (_, world) => {
  it("adds nothing to text that was stored under http", async () => {
    await sendOld(world);
    expect(await send(world, TEXT)).toEqual({ quads: 0, chunks: 3 });
    expect(await stored(world)).toEqual(under(HTTP));
    expect(await rowsIn(factsOf(world), "chunks", world)).toBe(3);
  });

  it("adds nothing to text that was stored under https", async () => {
    await send(world, TEXT);
    expect(await send(world, TEXT)).toEqual({ quads: 0, chunks: 3 });
    expect(await stored(world)).toEqual(under(HTTPS));
    expect(await rowsIn(factsOf(world), "chunks", world)).toBe(3);
  });

  it("adds only the lines that are missing", async () => {
    const [first, , last] = await oldFacts();
    await sendOld(world, [first!, last!]);
    expect(await send(world, TEXT)).toEqual({ quads: 0, chunks: 3 });
    expect(await stored(world)).toEqual([
      [HTTP, LINES[0]],
      [HTTPS, LINES[1]],
      [HTTP, LINES[2]],
    ]);
  });

  it("sets up a database that was emptied", async () => {
    await send(world, "something");
    const { results } = await factsOf(world)
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('chunks_fts', 'chunks', 'quads', 'provenance', 'world_versions', 'worlds_data_plane_schema') ORDER BY name = 'chunks_fts' DESC",
      )
      .all();
    for (const { name } of results) {
      await factsOf(world).prepare(`DROP TABLE ${name}`).run();
    }
    await send(world, TEXT);
    expect(await stored(world)).toEqual(under(HTTPS));
  });
});

it("doesn't look at the text of another world", async () => {
  await addWorld("w_00000000000000000000000003", "ns-1");
  await sendOld("w_00000000000000000000000003");
  await send(WORLD_A, TEXT);
  expect(await stored(WORLD_A)).toEqual(under(HTTPS));
});

it("writes the text when http has it in another graph or item", async () => {
  const facts = await oldFacts();
  await sendOld(WORLD_A, [
    facts[0]!.replace("urn:wazoo:import:", "urn:other:"),
    facts[1]!.replace("urn:wazoo:chunk:", "urn:other:"),
  ]);
  await send(WORLD_A, TEXT);
  const added = (await stored(WORLD_A)).filter(([p]) => p === HTTPS);
  expect(added).toEqual(under(HTTPS));
});

it("writes the text when http has it only by inference", async () => {
  await sendOld(WORLD_A);
  db.raw.exec("UPDATE quads SET derived = 1");
  db.raw.exec(
    `INSERT INTO world_inference (world_id, enabled, update_time) VALUES ('${WORLD_A}', 1, '')`,
  );
  clearSdkCache();
  await send(WORLD_A, TEXT);
  const added = (await stored(WORLD_A)).filter(([p]) => p === HTTPS);
  expect(added).toEqual(under(HTTPS));
});

it("works on facts from before inference existed", async () => {
  await sendOld(WORLD_A);
  db.raw.exec("ALTER TABLE quads DROP COLUMN derived");
  await send(WORLD_A, TEXT);
  const texts = db.raw.prepare("SELECT p FROM quads").all();
  expect(texts).toEqual(LINES.map(() => ({ p: HTTP })));
});

it("finds every line of a text that takes two lookups", async () => {
  const lines = Array.from({ length: 5002 }, (_, i) => `line ${i}`);
  const text = lines.join("\n");
  await sendOld(WORLD_A, await oldFacts(text, lines));
  await send(WORLD_A, text);
  const count = db.raw.prepare("SELECT p, count(*) AS n FROM quads GROUP BY p");
  expect(count.all()).toEqual([{ p: HTTP, n: 5002 }]);
});

it("finds the facts by the world's key", async () => {
  const spy = vi.spyOn(db, "prepare");
  await send(WORLD_A, TEXT);
  const [sql] = spy.mock.calls
    .map(([text]) => text)
    .filter((text) => /quad_id IN \(SELECT value FROM json_each/.test(text));
  spy.mockRestore();
  const plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{
    detail: string;
  }>;
  expect(plan[0]!.detail).toMatch(
    /^SEARCH quads USING .*INDEX.* \(world_id=\? AND quad_id=\?\)$/,
  );
});

it("fails when a connected database doesn't answer the lookup", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await sendOld(WORLD_B);
  outage.sql = /quad_id IN \(SELECT value FROM json_each/;
  asked.length = 0;
  const res = await http(makeEnv(), "w-token", `/worlds/${WORLD_B}/import`, {
    method: "POST",
    body: JSON.stringify({ data: TEXT, contentType: "text/plain" }),
  });
  expect(res.status).toBe(503);
  expect(asked.some((sql) => outage.sql!.test(sql))).toBe(true);
  outage.sql = undefined;
  expect(await stored(WORLD_B)).toEqual(under(HTTP));
});
