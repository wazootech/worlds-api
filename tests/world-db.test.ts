import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCloudflareWorldsSdk } from "@wazootech/worlds-cloudflare";
import {
  clearSdkCache,
  clearSdkCacheForWorld,
  getWorldSdk,
  resolveWorldDatabase,
} from "@/lib/world-db";

vi.mock("@wazootech/worlds-cloudflare", () => ({
  createCloudflareWorldsSdk: vi.fn(),
}));

const createSdkMock = vi.mocked(createCloudflareWorldsSdk);

const env = {
  DB: { prepare: vi.fn() } as any,
  VECTORIZE_INDEX: {
    query: vi.fn(),
    upsert: vi.fn(),
    deleteByIds: vi.fn(),
  } as any,
} as any;

/** The SDK is always handed the metering wrapper around the D1 binding. */
const meteredDb = expect.objectContaining({
  prepare: expect.any(Function),
  batch: expect.any(Function),
});

/** The engine hands over each write whole, so that its size is known first. */
const whole = { maxWriteBatchSize: Infinity, maxBatchWeight: Infinity };

/** The SDK is also handed the key that stands for the binding. */
const keyed = { databaseKey: expect.any(Object) };

const worldRef = {
  worldId: "w_00000000000000000000000001",
  namespace: "ns",
  embeddingModel: "use",
  chunkSize: 1000,
  topK: 5,
  minScore: 0.5,
};

describe("getWorldSdk", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSdkCache();
    createSdkMock.mockResolvedValue({} as never);
  });

  it("threads the Vectorize binding and candidateCount into the SDK factory", async () => {
    await getWorldSdk(env, worldRef, 40);

    expect(createSdkMock).toHaveBeenCalledWith({
      ...whole,
      ...keyed,
      database: meteredDb,
      worldId: "w_00000000000000000000000001",
      candidateCount: 40,
      vectorize: env.VECTORIZE_INDEX,
    });
  });

  it("hands the SDK a database that delegates to the D1 binding", async () => {
    const prepared = {};
    const db = { prepare: vi.fn().mockReturnValue(prepared) } as any;
    await getWorldSdk({ DB: db } as any, worldRef);
    const { database } = createSdkMock.mock.calls[0]![0] as any;
    database.prepare("SELECT 1");
    expect(db.prepare).toHaveBeenCalledWith("SELECT 1");
  });

  it("keeps one database key per binding until the cache is cleared", async () => {
    const keyOf = async (of: unknown) => {
      clearSdkCacheForWorld(worldRef.worldId);
      createSdkMock.mockClear();
      await getWorldSdk(of as never, worldRef);
      return createSdkMock.mock.calls[0]![0].databaseKey;
    };
    const key = await keyOf(env);
    expect(await keyOf({ ...env })).toBe(key);
    expect(await keyOf({ ...env, DB: { prepare: vi.fn() } })).not.toBe(key);
    clearSdkCache();
    expect(await keyOf(env)).not.toBe(key);
  });

  it("passes inference only for a world that opted in", async () => {
    await getWorldSdk(env, worldRef);
    expect(createSdkMock.mock.calls[0]![0]).not.toHaveProperty("inference");

    clearSdkCache();
    createSdkMock.mockClear();
    await getWorldSdk(env, { ...worldRef, inference: { enabled: false } });
    expect(createSdkMock.mock.calls[0]![0]).not.toHaveProperty("inference");

    clearSdkCache();
    createSdkMock.mockClear();
    const inference = {
      enabled: true,
      graphs: "union" as const,
      maxAssertedQuads: 50,
    };
    await getWorldSdk(env, { ...worldRef, inference });
    expect(createSdkMock.mock.calls[0]![0]).toMatchObject({ inference });
  });

  it("does not pass vectorize when the binding is absent", async () => {
    const noVectorEnv = { ...env, VECTORIZE_INDEX: undefined };
    await getWorldSdk(noVectorEnv, worldRef);

    expect(createSdkMock).toHaveBeenCalledWith({
      ...whole,
      ...keyed,
      database: meteredDb,
      worldId: "w_00000000000000000000000001",
    });
  });

  it("omits candidateCount for non-search callers", async () => {
    await getWorldSdk(env, worldRef);

    expect(createSdkMock).toHaveBeenCalledWith({
      ...whole,
      ...keyed,
      database: meteredDb,
      worldId: "w_00000000000000000000000001",
      vectorize: env.VECTORIZE_INDEX,
    });
  });

  it("stays keyword-only (no throw) without a KEK or credential", async () => {
    await expect(getWorldSdk(env, worldRef)).resolves.toBeDefined();
    expect(createSdkMock).toHaveBeenCalledWith(
      expect.not.objectContaining({ embeddingService: expect.anything() }),
    );
  });

  it("clearSdkCacheForWorld evicts only that world's SDK instances", async () => {
    await getWorldSdk(env, worldRef, 20);
    await getWorldSdk(env, worldRef, 40);
    const otherRef = {
      ...worldRef,
      worldId: "w_00000000000000000000000002",
    };
    await getWorldSdk(env, otherRef);
    createSdkMock.mockClear();

    clearSdkCacheForWorld("w_00000000000000000000000001");
    await getWorldSdk(env, worldRef, 20);
    await getWorldSdk(env, worldRef, 40);
    // Other world's SDK is still cached.
    await getWorldSdk(env, otherRef);

    expect(createSdkMock).toHaveBeenCalledTimes(2);
  });
});

describe("resolveWorldDatabase", () => {
  it("returns null for unknown or inactive worlds", async () => {
    const queryOneMock = vi.fn().mockResolvedValue(null);
    const db = { prepare: vi.fn() } as any;
    const envWithDb = { DB: db } as any;
    vi.spyOn(await import("@/lib/db"), "queryOne").mockImplementation(
      queryOneMock,
    );
    const result = await resolveWorldDatabase(
      envWithDb,
      "w_00000000000000000000000003",
    );
    expect(result).toBeNull();
    expect(queryOneMock).toHaveBeenCalledWith(
      db,
      expect.stringContaining("WHERE w.world_id = ? AND w.state = 'active'"),
      ["w_00000000000000000000000003"],
    );
  });

  it("maps the joined inference columns onto the ref", async () => {
    const row = {
      world_id: "w_00000000000000000000000003",
      namespace: "ns",
      embedding_model: "m",
      chunk_size: 1,
      top_k: 2,
      min_score: 0,
    };
    const spy = vi.spyOn(await import("@/lib/db"), "queryOne");
    spy.mockResolvedValueOnce({
      ...row,
      inference_enabled: 1,
      inference_graphs: "per-graph",
      inference_max_asserted_quads: 9,
    });
    expect(
      (await resolveWorldDatabase({ DB: {} } as any, row.world_id))?.inference,
    ).toEqual({ enabled: true, graphs: "per-graph", maxAssertedQuads: 9 });

    spy.mockResolvedValueOnce({
      ...row,
      inference_enabled: null,
      inference_graphs: null,
      inference_max_asserted_quads: null,
    });
    expect(
      (await resolveWorldDatabase({ DB: {} } as any, row.world_id))?.inference,
    ).toBeUndefined();
  });
});
