import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseTurtleQuads } from "@wazootech/sparql-engine";
import { setCredential, setWorldState } from "@/lib/embeddings/store";
import {
  db,
  embedText,
  http,
  makeEnv,
  MODEL,
  SECRET_KEY,
  sparql,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson, type ErrorBody } from "./helpers/json";

// Runs the real @wazootech/worlds-cloudflare engine with a fake OpenAI.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

beforeEach(async () => {
  await setCredential(makeEnv(), "ns-1", "openai", SECRET_KEY);
  await setWorldState(makeEnv(), WORLD_A, "ready", MODEL);
});

async function load(data: string) {
  const res = await http(makeEnv(), "w-token", `/worlds/${WORLD_A}/import`, {
    method: "POST",
    body: JSON.stringify({ data }),
  });
  expect(res.status).toBe(200);
}

const get = (query: string, format = "application/n-quads") =>
  http(
    makeEnv(),
    "w-token",
    `/worlds/${WORLD_A}/export?format=${encodeURIComponent(format)}${query}`,
  );

async function lines(query: string) {
  const res = await get(query);
  expect(res.status).toBe(200);
  return (await res.text()).trim().split("\n");
}

const facts = (n: number) =>
  Array.from({ length: n }, (_, i) => `<urn:s${i}> <urn:p> "text ${i}" .`).join(
    "\n",
  );

/** The line that a text should have in the file. */
function lineOf(text: string): string {
  const hash = createHash("sha256").update(text).digest("hex");
  const vector = Buffer.from(new Float32Array(embedText(text)).buffer);
  return `#wazoo-vector-1 ${MODEL} 1536 ${hash} ${vector.toString("base64")}`;
}

it("has no vectors unless asked", async () => {
  await load(facts(2));
  expect((await lines("")).filter((line) => line.startsWith("#"))).toEqual([]);
});

it("puts the vector of a text after its fact, and none after others", async () => {
  await load(`${facts(250)}\n<urn:a> <urn:p> <urn:b> .`);
  const found = await lines("&vectors=true");
  const plain = await lines("");
  expect(found.filter((line) => !line.startsWith("#"))).toEqual(plain);
  let expected: string[] = [];
  for (const line of plain) {
    const text = /"(.*)"/.exec(line)?.[1];
    expected = expected.concat(line, text ? lineOf(text) : []);
  }
  expect(found).toEqual(expected);
});

it("has one vector for each chunk of a long text", async () => {
  const text = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
  await load(`<urn:a> <urn:p> "${text}" .`);
  const chunks = db.raw
    .prepare("SELECT value FROM chunks ORDER BY chunk_id")
    .all() as Array<{ value: string }>;
  expect(chunks.length).toBeGreaterThan(1);
  const [, ...vectors] = await lines("&vectors=true");
  expect(vectors).toEqual(chunks.map(({ value }) => lineOf(value)));
});

it("is an ordinary N-Quads file, whole or in pages", async () => {
  await load(facts(5));
  const whole = await lines("&vectors=true");
  expect(parseTurtleQuads(whole.join("\n"))).toHaveLength(5);
  const paged: string[] = [];
  for (const offset of [0, 2, 4]) {
    paged.push(...(await lines(`&vectors=true&limit=2&offset=${offset}`)));
  }
  expect(paged).toEqual(whole);
});

it("leaves out what a deleted fact left behind", async () => {
  await load(facts(2));
  await sparql(makeEnv(), WORLD_A, "DELETE WHERE { <urn:s0> ?p ?o }");
  expect(await lines("&vectors=true")).toHaveLength(2);
});

describe("refuses", () => {
  const refused = async (res: Response, expected: object) => {
    expect(res.status).toBe(400);
    const { error } = await readJson<ErrorBody>(res);
    expect(error).toMatchObject(expected);
  };
  const UNUSABLE = { code: "INVALID_ARGUMENT", reason: "VECTORS_UNUSABLE" };

  it("another format", async () => {
    const res = await get("&vectors=true", "application/trig");
    await refused(res, { code: "UNSUPPORTED_FORMAT" });
  });

  it.each([
    ["stale", MODEL],
    ["partial", MODEL],
    ["ready", "openai/text-embedding-3-large"],
  ] as const)("a world that is %s with %s", async (state, model) => {
    await load(facts(1));
    await setWorldState(makeEnv(), WORLD_A, state, model);
    await refused(await get("&vectors=true"), UNUSABLE);
  });

  it("a world where a text has no vector", async () => {
    await load(facts(3));
    db.raw.exec("UPDATE chunks SET vector = NULL WHERE value = 'text 1'");
    await refused(await get("&vectors=true"), UNUSABLE);
    expect((await get("")).status).toBe(200);
  });
});
