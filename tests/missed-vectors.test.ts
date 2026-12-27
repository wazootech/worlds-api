import { beforeEach, expect, it, vi } from "vitest";
import type { Env } from "@/env";
import { getWorldState, setCredential } from "@/lib/embeddings/store";
import {
  chunkRows,
  db,
  executionCtx,
  fetchMock,
  http,
  importTurtle,
  KEPT,
  makeEnv,
  SECRET_KEY,
  useCleanupHarness,
  vectorize,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

const LATE = "Wombats produce cube shaped droppings";

let env: Env;

const state = async () => (await getWorldState(env, WORLD_A))?.state;

const setKeyStatus = (status: string) =>
  db.raw.prepare("UPDATE embedding_credentials SET status = ?").run(status);

async function reindex(): Promise<string> {
  const path = `/worlds/${WORLD_A}/reindex`;
  const res = await http(env, "w-token", path, { method: "POST" });
  return ((await res.json()) as { status: string }).status;
}

const addLate = () =>
  http(env, "w-token", `/worlds/${WORLD_A}/import`, {
    method: "POST",
    body: JSON.stringify({ data: `<urn:late> <urn:p> "${LATE}" .` }),
  });

beforeEach(async () => {
  env = makeEnv();
  await setCredential(env, "ns-1", "openai", SECRET_KEY);
  await importTurtle(env, WORLD_A, KEPT);
  expect(await reindex()).toBe("completed");
  expect(await state()).toBe("ready");
});

it("is partial when an older reindex clears a text that a newer one indexed", async () => {
  const answer = fetchMock.getMockImplementation() as typeof fetch;
  // The older one has read the facts, and clears the index after this.
  fetchMock.mockImplementationOnce(async (url: string, init: RequestInit) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    await addLate();
    expect(await reindex()).toBe("completed");
    expect(await state()).toBe("ready");
    return answer(url, init);
  });
  expect(await reindex()).toBe("in_progress");
  expect(chunkRows(WORLD_A).map((row) => row.value)).toEqual([KEPT]);
  expect(await state()).toBe("partial");
  expect(await reindex()).toBe("completed");
  expect(chunkRows(WORLD_A)).toHaveLength(2);
  expect(await state()).toBe("ready");
});

it("is partial when an older reindex writes vectors of the model before", async () => {
  const answer = fetchMock.getMockImplementation() as typeof fetch;
  fetchMock.mockImplementationOnce(async (url: string, init: RequestInit) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const changed = await http(env, "w-token", `/worlds/${WORLD_A}`, {
      method: "PATCH",
      body: JSON.stringify({ embeddingModel: "openai/text-embedding-3-large" }),
    });
    expect(changed.status).toBe(200);
    expect(await reindex()).toBe("completed");
    expect(await state()).toBe("ready");
    return answer(url, init);
  });
  expect(await reindex()).toBe("in_progress");
  expect(await state()).toBe("partial");
  expect(await reindex()).toBe("completed");
  expect(await state()).toBe("ready");
});

/** More text than the engine reads, embeds and writes at once. */
const importPages = () =>
  http(env, "w-token", `/worlds/${WORLD_A}/import`, {
    method: "POST",
    body: JSON.stringify({
      data: Array.from(
        { length: 1500 },
        (_, i) =>
          `<urn:s:${i}> <urn:p> ${i % 100 ? `<urn:o:${i}>` : `"water ${i}"`} .`,
      ).join("\n"),
    }),
  });

/** Lets a newer reindex finish while the older one embeds its first page. */
function newerReindexFirst(thenFail: () => void) {
  const answer = fetchMock.getMockImplementation() as typeof fetch;
  fetchMock.mockImplementationOnce(async (url: string, init: RequestInit) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await reindex()).toBe("completed");
    expect(await state()).toBe("ready");
    thenFail();
    return answer(url, init);
  });
}

it("is partial when the provider fails an older reindex after a newer one", async () => {
  await importPages();
  const all = chunkRows(WORLD_A).length;
  newerReindexFirst(() => {
    // The older one clears the index for its first page, and fails on the next.
    const refused = new Response("{}", { status: 400 });
    fetchMock.mockResolvedValueOnce(refused);
  });
  await reindex();
  expect(chunkRows(WORLD_A).length).toBeLessThan(all);
  expect(await state()).toBe("partial");
  expect(await reindex()).toBe("completed");
  expect(chunkRows(WORLD_A)).toHaveLength(all);
  expect(await state()).toBe("ready");
});

it("stays ready when an older window, which clears nothing, fails", async () => {
  await addLate();
  env = makeEnv({ EMBEDDING_REINDEX_MAX_CHUNKS: "1" });
  fetchMock.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await reindex()).toBe("in_progress");
    expect(await reindex()).toBe("completed");
    return new Response("{}", { status: 400 });
  });
  await reindex();
  expect(chunkRows(WORLD_A)).toHaveLength(2);
  expect(await state()).toBe("ready");
});

it("is partial when Vectorize fails an older reindex after a newer one", async () => {
  newerReindexFirst(() => {
    vi.spyOn(vectorize, "upsert").mockRejectedValueOnce(new Error("down"));
  });
  expect(await reindex()).toBe("completed_with_vector_errors");
  expect(await state()).toBe("partial");
  expect(await reindex()).toBe("completed");
  expect(await state()).toBe("ready");
});

it("is partial after a database error in the middle of a reindex", async () => {
  await importPages();
  const all = chunkRows(WORLD_A).length;
  const batch = db.batch.bind(db);
  const failing = vi.spyOn(db, "batch").mockImplementation(async (list) => {
    if (chunkRows(WORLD_A).length < all) throw new Error("D1_ERROR: reset");
    return batch(list);
  });
  const path = `/worlds/${WORLD_A}/reindex`;
  const res = await http(env, "w-token", path, { method: "POST" });
  expect(res.status).toBe(500);
  expect(chunkRows(WORLD_A).length).toBeLessThan(all);
  expect(await state()).toBe("partial");
  failing.mockRestore();
  expect(await reindex()).toBe("completed");
  expect(chunkRows(WORLD_A)).toHaveLength(all);
  expect(await state()).toBe("ready");
});

it("is partial after a reindex without a usable key", async () => {
  setKeyStatus("invalid");
  expect(await reindex()).toBe("completed");
  expect(chunkRows(WORLD_A)).toEqual([{ value: KEPT, has_vec: 0 }]);
  expect(await state()).toBe("partial");
  setKeyStatus("active");
  expect(await reindex()).toBe("completed");
  expect(await state()).toBe("ready");
});

it("checks an import whose client goes away", async () => {
  setKeyStatus("invalid");
  const kept = vi.spyOn(executionCtx, "waitUntil");
  const gone = addLate();
  // The runtime goes on only for what it was given.
  await vi.waitFor(() => expect(kept).toHaveBeenCalledTimes(1));
  await kept.mock.calls[0]![0];
  expect(await state()).toBe("partial");
  await gone;
});
