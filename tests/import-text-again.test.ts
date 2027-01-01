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
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

// Runs the real @wazootech/worlds-cloudflare engine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
useCleanupHarness();

const HTTP = "http://schema.org/text";
const HTTPS = "https://schema.org/text";
const TEXT =
  'Ann lives in Turin\n\n  She said "ciao" \\ left\nhttp://a.example';
const LINES = [
  "Ann lives in Turin",
  'She said "ciao" \\ left',
  "http://a.example",
];

beforeEach(() => {
  db.raw.exec("DELETE FROM world_storage; DELETE FROM world_inference");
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
/** The number of chunks that a world has. */
const chunkCount = () =>
  (
    db.raw
      .prepare("SELECT count(*) AS n FROM chunks WHERE world_id = ?")
      .get(WORLD_A) as { n: number }
  ).n;

describe("the same text again", () => {
  const world = WORLD_A;

  it("adds nothing to text that was stored under http", async () => {
    await sendOld(world);
    expect(await send(world, TEXT)).toEqual({ quads: 0, chunks: 3 });
    expect(await stored(world)).toEqual(under(HTTP));
    expect(chunkCount()).toBe(3);
  });

  it("adds nothing to text that was stored under https", async () => {
    await send(world, TEXT);
    expect(await send(world, TEXT)).toEqual({ quads: 0, chunks: 3 });
    expect(await stored(world)).toEqual(under(HTTPS));
    expect(chunkCount()).toBe(3);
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
    const tables = db.raw
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('chunks_fts', 'chunks', 'quads', 'provenance', 'world_versions', 'worlds_data_plane_schema') ORDER BY name = 'chunks_fts' DESC",
      )
      .all() as Array<{ name: string }>;
    for (const { name } of tables) db.raw.exec(`DROP TABLE ${name}`);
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
