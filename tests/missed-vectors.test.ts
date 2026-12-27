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
