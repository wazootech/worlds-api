import { describe, expect, it, vi } from "vitest";
import {
  addWorld,
  chunkRows,
  deleteQuokka,
  importTurtle,
  KEPT,
  makeEnv,
  REMOVED,
  search,
  seedReadyWorld,
  useCleanupHarness,
  vectorize,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";

const limits = vi.hoisted(() => ({ maxPages: 50 }));
vi.mock("@/lib/embeddings/vectors/constants", async (original) => ({
  ...(await original<object>()),
  get MAX_PAGES() {
    return limits.maxPages;
  },
}));

// Runs the real @wazootech/worlds-cloudflare engine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

const contents = async (...args: Parameters<typeof search>) =>
  (await search(...args)).results.map(({ content }) => content);

describe("search does not return deleted text (worlds-api#216)", () => {
  it("in a world that never had an embedding key", async () => {
    const env = makeEnv();
    await importTurtle(env, WORLD_A, REMOVED, KEPT);
    expect(await contents(env, WORLD_A, "quokka")).toEqual([REMOVED]);

    expect((await deleteQuokka(env, WORLD_A)).status).toBe(200);
    // Its search row is still there, so this tests the query.
    expect(chunkRows(WORLD_A).map(({ value }) => value)).toContain(REMOVED);
    expect(await contents(env, WORLD_A, "quokka")).toEqual([]);
    expect(await contents(env, WORLD_A, "penguins")).toEqual([KEPT]);
  });

  it("when its vector could not be deleted", async () => {
    const env = makeEnv();
    await seedReadyWorld(env);
    expect((await search(env, WORLD_A, "quokka")).mode).toBe("hybrid");

    vectorize.failDelete = true;
    expect((await deleteQuokka(env, WORLD_A)).status).toBe(200);
    expect(vectorize.texts(WORLD_A)).toContain(REMOVED);
    const after = await search(env, WORLD_A, "quokka");
    expect(after.mode).toBe("keyword");
    expect(after.results).toEqual([]);
  });

  it("when cleanup stops before it reaches the vector", async () => {
    const env = makeEnv();
    await seedReadyWorld(env);
    limits.maxPages = 0;
    try {
      const body = await (await deleteQuokka(env, WORLD_A)).json();
      expect(body).toMatchObject({ vectorCleanup: { incomplete: true } });
    } finally {
      limits.maxPages = 50;
    }
    // The row stays, because a retry finds the vector through it.
    expect(chunkRows(WORLD_A).map(({ value }) => value)).toContain(REMOVED);
    const after = await search(env, WORLD_A, "quokka");
    expect(after.mode).toBe("keyword");
    expect(after.results).toEqual([]);
  });

  it("and another world keeps the same text", async () => {
    const env = makeEnv();
    await addWorld(WORLD_B, "ns-1");
    await importTurtle(env, WORLD_A, REMOVED);
    await importTurtle(env, WORLD_B, REMOVED);
    await deleteQuokka(env, WORLD_A);
    expect(await contents(env, WORLD_A, "quokka")).toEqual([]);
    expect(await contents(env, WORLD_B, "quokka")).toEqual([REMOVED]);
  });
});

describe("keyword search", () => {
  it("finds a text that holds only some words of the query", async () => {
    const env = makeEnv();
    await importTurtle(env, WORLD_A, REMOVED, KEPT);
    expect(await contents(env, WORLD_A, "payment quokka")).toEqual([REMOVED]);
    expect(await contents(env, WORLD_A, "payment")).toEqual([]);
  });
});
