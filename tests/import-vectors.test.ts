import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getWorldState,
  revokeCredential,
  setCredential,
  setWorldState,
} from "@/lib/embeddings/store";
import { clearSdkCache } from "@/lib/world-db";
import {
  addWorld,
  db,
  fetchMock,
  http,
  makeEnv,
  MODEL,
  search,
  SECRET_KEY,
  useCleanupHarness,
  vectorize,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";
import { readJson, type ErrorBody } from "./helpers/json";
import { factsOf } from "./helpers/same-facts";

// Runs the real @wazootech/worlds-cloudflare engine with a fake OpenAI.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

useCleanupHarness();

const N_QUADS = "application/n-quads";
const LONG = Array.from({ length: 400 }, (_, i) => `word${i}`).join(" ");
const FACTS = [
  '<urn:a> <urn:p> "The quokka eats bamboo" .',
  '<urn:b> <urn:p> "The quokka eats bamboo"@en .',
  '<urn:c> <urn:p> "Penguins glide through icy water" <urn:g> .',
  `<urn:d> <urn:p> "${LONG}" .`,
  "<urn:a> <urn:q> <urn:b> .",
].join("\n");

function send(data: string, extra = {}, worldId = WORLD_B, env = makeEnv()) {
  clearSdkCache(); // as a new isolate would
  return http(env, "w-token", `/worlds/${worldId}/import`, {
    method: "POST",
    body: JSON.stringify({ data, contentType: N_QUADS, ...extra }),
  });
}

const sendVectors = (data: string, extra = {}) =>
  send(data, { vectors: true, ...extra });

async function exported() {
  const format = encodeURIComponent(N_QUADS);
  const path = `/worlds/${WORLD_A}/export?format=${format}&vectors=true`;
  const res = await http(makeEnv(), "w-token", path);
  expect(res.status).toBe(200);
  return res.text();
}

const state = async () => (await getWorldState(makeEnv(), WORLD_B))?.state;

const storedVectors = (worldId: string) =>
  db.raw
    .prepare(
      "SELECT quad_id, value, hex(vector) AS vector FROM chunks WHERE world_id = ? ORDER BY quad_id, value",
    )
    .all(worldId);

/** The vectors that semantic search reads, by their text. */
const searchVectors = (worldId: string) =>
  [...vectorize.store.values()]
    .filter(({ metadata }) => metadata.world_id === worldId)
    .map(({ values, metadata }) => [metadata.value, [...values]] as const)
    .sort(([a], [b]) => (a! < b! ? -1 : 1));

async function refused(res: Response, message: string) {
  expect(res.status).toBe(400);
  const { error } = await readJson<ErrorBody>(res);
  expect(error).toMatchObject({
    code: "INVALID_ARGUMENT",
    reason: "VECTORS_UNUSABLE",
  });
  expect(error.message).toContain(message);
  expect(storedVectors(WORLD_B)).toEqual([]);
  expect(fetchMock).not.toHaveBeenCalled();
}

let file: string;

beforeEach(async () => {
  await addWorld(WORLD_B, "ns-1");
  await setCredential(makeEnv(), "ns-1", "openai", SECRET_KEY);
  await setWorldState(makeEnv(), WORLD_A, "ready", MODEL);
  expect((await send(FACTS, {}, WORLD_A)).status).toBe(200);
  file = await exported();
  fetchMock.mockClear();
});

it("moves facts and vectors without a call to the embedding service", async () => {
  expect((await sendVectors(file)).status).toBe(200);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(await factsOf(WORLD_B)).toEqual(await factsOf(WORLD_A));
  expect(storedVectors(WORLD_B)).toEqual(storedVectors(WORLD_A));
  expect(storedVectors(WORLD_B).length).toBeGreaterThan(5);
  // As the engine rounds them for the search index.
  const rounded = searchVectors(WORLD_A).map(([text, values]) => [
    text,
    [...new Float32Array(values)],
  ]);
  expect(searchVectors(WORLD_B)).toEqual(rounded);

  expect(await state()).toBe("ready");
  const found = await search(makeEnv(), WORLD_B, "icy penguins");
  expect(found.mode).toBe("hybrid");
  expect(found.results[0]?.content).toContain("Penguins");
});

it("moves them in parts, split after any fact", async () => {
  const parts = file.split(/^(?=<)/m);
  expect(parts).toHaveLength(5);
  for (const part of parts) {
    expect((await sendVectors(part, { document: "a" })).status).toBe(200);
    expect(await state()).toBe("ready");
  }
  // Sending one again changes nothing.
  expect((await sendVectors(parts[0]!, { document: "a" })).status).toBe(200);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(storedVectors(WORLD_B)).toEqual(storedVectors(WORLD_A));
});

it("takes more than one database batch without a call", async () => {
  const facts = Array.from(
    { length: 400 },
    (_, i) => `<urn:s${i}> <urn:p> "text ${i}" .`,
  );
  expect((await send(facts.join("\n"), {}, WORLD_A)).status).toBe(200);
  file = await exported();
  fetchMock.mockClear();
  expect((await sendVectors(file)).status).toBe(200);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(storedVectors(WORLD_B)).toEqual(storedVectors(WORLD_A));
});

it("imports the facts alone without the option", async () => {
  expect((await send(file)).status).toBe(200);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(await state()).toBeUndefined();
  expect(await factsOf(WORLD_B)).toEqual(await factsOf(WORLD_A));
});

describe("refuses, and still takes the facts alone:", () => {
  const vector = (numbers: number[]) =>
    Buffer.from(new Float32Array(numbers).buffer).toString("base64");
  const zeros = new Array<number>(1536).fill(0);
  const withVector = (value: string) =>
    file.replace(/ [A-Za-z0-9+/=]{8192}$/m, ` ${value}`);

  it.each<[string, () => string, string]>([
    [
      "another model",
      () => file.replaceAll("3-small", "3-large"),
      "text-embedding-3-large",
    ],
    ["another size", () => file.replaceAll(" 1536 ", " 512 "), "size 512"],
    [
      "a missing vector",
      () => file.replace(/^(<urn:c> .*\n)#.*\n/m, "$1"),
      "have no vector in this file",
    ],
    ["no vectors", () => FACTS, "have no vector in this file"],
    ["a short vector", () => withVector(vector([1, 2])), "8 bytes"],
    ["a vector of zeros", () => withVector(vector(zeros)), "can't use"],
    [
      "a number that isn't one",
      () => withVector(vector([NaN, ...zeros.slice(1)])),
      "can't use",
    ],
    [
      "an infinite number",
      () => withVector(vector([Infinity, ...zeros.slice(1)])),
      "can't use",
    ],
    [
      "a huge number",
      () => withVector(vector([1e30, ...zeros.slice(1)])),
      "can't use",
    ],
    ["a broken line", () => `${file}#wazoo-vector-1 x\n`, "can't be read"],
    ["a later version", () => `${file}#wazoo-vector-2 x\n`, "can't be read"],
  ])("%s", async (_, data, message) => {
    await refused(await sendVectors(data()), message);
    expect(await state()).toBeUndefined();
    expect((await send(data())).status).toBe(200);
    expect(await factsOf(WORLD_B)).toEqual(await factsOf(WORLD_A));
  });
});

it("takes an export whose provider answered one text a little differently", async () => {
  // Real providers do: the same text again, in another request.
  const embed = fetchMock.getMockImplementation() as typeof fetch;
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    const body = await readJson<{ data: { embedding: number[] }[] }>(
      await embed(url, init),
    );
    for (const { embedding } of body.data) embedding[0]! += 1e-4;
    return Response.json(body);
  });
  const again = '<urn:e> <urn:p> "The quokka eats bamboo" .';
  expect((await send(again, {}, WORLD_A)).status).toBe(200);
  file = await exported();
  const lines = file.split("\n").filter((line) => line.startsWith("#"));
  const hashes = new Set(lines.map((line) => line.split(" ")[3]));
  expect(new Set(lines).size).toBeGreaterThan(hashes.size);
  fetchMock.mockClear();

  expect((await sendVectors(file)).status).toBe(200);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(await factsOf(WORLD_B)).toEqual(await factsOf(WORLD_A));
  expect(await state()).toBe("ready");
});

it.each(["\u2028", "\u2029"])(
  "reads no vector line from inside a fact, after separator %#",
  async (separator) => {
    const fact = `<urn:e> <urn:p> "a${separator}#wazoo-vector-1 x" .`;
    expect((await send(fact, {}, WORLD_A)).status).toBe(200);
    file = await exported();
    expect(file).toContain(`${separator}#wazoo-vector-1 x`);
    expect((await sendVectors(file)).status).toBe(200);
    expect(await factsOf(WORLD_B)).toEqual(await factsOf(WORLD_A));
  },
);

it.each(['"""', "'''"])(
  "reads no vector line from inside a text of several lines, in %s",
  async (quotes) => {
    const text =
      "It says \\\\ . <urn:x#y>\n#wazoo-vector-1 x\n#wazoo-vector-2 .";
    const fact = `<urn:e#f> <urn:p> ${quotes}${text}${quotes} .\n`;
    expect((await send(fact, {}, WORLD_A)).status).toBe(200);
    file = await exported();
    expect((await sendVectors(file)).status).toBe(200);
    expect(await factsOf(WORLD_B)).toEqual(await factsOf(WORLD_A));

    // The same fact as it was first written, with the vectors after it.
    const vectors = file.split(/^(?=<)/m).map((part) => part.split("\n#"));
    const own = vectors.find(([line]) => line!.startsWith("<urn:e#f>"))!;
    const data = [fact.trimEnd(), ...own.slice(1)].join("\n#");
    expect((await sendVectors(data)).status).toBe(200);
    expect(await factsOf(WORLD_B)).toEqual(await factsOf(WORLD_A));
    expect(storedVectors(WORLD_B)).toEqual(storedVectors(WORLD_A));
  },
);

it("is the first request to an empty database", async () => {
  for (const table of [
    "chunks_fts",
    "chunks",
    "quads",
    "world_versions",
    "worlds_data_plane_schema",
  ]) {
    db.raw.exec(`DROP TABLE ${table}`);
  }
  expect((await sendVectors(file)).status).toBe(200);
  expect(await state()).toBe("ready");
});

it("keeps the state of a world when it refuses", async () => {
  await setWorldState(makeEnv(), WORLD_B, "stale", MODEL, {
    staleReason: "model_changed",
  });
  const before = await getWorldState(makeEnv(), WORLD_B);
  await refused(await sendVectors(FACTS), "have no vector in this file");
  expect(await getWorldState(makeEnv(), WORLD_B)).toEqual({
    ...before,
    update_time: expect.any(String),
  });
});

it("refuses a world whose text has no vectors yet", async () => {
  expect((await send('<urn:x> <urn:p> "text" .')).status).toBe(200);
  const res = await sendVectors(file);
  expect(res.status).toBe(400);
  expect(await state()).toBeUndefined();
});

it("needs an embedding key", async () => {
  await revokeCredential(makeEnv(), "ns-1", "openai");
  const res = await sendVectors(file);
  expect(res.status).toBe(409);
  const { error } = await readJson<ErrorBody>(res);
  expect(error.code).toBe("EMBEDDING_CREDENTIAL_REQUIRED");
});

it("needs N-Quads", async () => {
  const res = await sendVectors(file, { contentType: "application/trig" });
  expect(res.status).toBe(400);
});

it("keeps the limits on a request and on the world", async () => {
  const env = (name: string, value: number) =>
    makeEnv({ [name]: String(value) });
  const status = async (limits: ReturnType<typeof makeEnv>) =>
    (await send(file, { vectors: true }, WORLD_B, limits)).status;
  expect(await status(env("MAX_IMPORT_BYTES", 10_000))).toBe(413);
  expect(await status(env("MAX_IMPORT_QUADS", 4))).toBe(413);
  expect(await status(env("WORLD_STORAGE_LIMIT_BYTES", 100_000))).toBe(413);
  expect(storedVectors(WORLD_B)).toEqual([]);
  expect(await state()).toBeUndefined();
  // The facts without their vectors fit.
  const limits = env("WORLD_STORAGE_LIMIT_BYTES", 100_000);
  expect((await send(FACTS, {}, WORLD_B, limits)).status).toBe(200);
});
