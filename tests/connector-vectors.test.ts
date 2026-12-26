import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectorClient } from "@/lib/connector/client";
import { ConnectorFailure } from "@/lib/connector/answer";
import { connectorVectors } from "@/lib/connector/vectors";

function fake(answer: (path: string, body: any) => unknown) {
  const call = vi.fn(async (_method: string, path: string, body = "") =>
    JSON.stringify(answer(path, JSON.parse(body))),
  );
  return {
    call,
    index: connectorVectors({ call } as never as ConnectorClient),
  };
}
const vector = (i: number) => ({
  id: `v${i}`,
  values: new Float32Array([i, 0.5]),
  metadata: { world_id: "w" },
});

it("sends plain numbers, and few enough vectors at once", async () => {
  const sent: any[] = [];
  const { index } = fake((_, { vectors }) => {
    sent.push(vectors);
    return { mutationId: "m" };
  });
  await index.upsert(Array.from({ length: 25 }, (_, i) => vector(i)) as never);
  expect(sent.map((vectors) => vectors.length)).toEqual([10, 10, 5]);
  expect(sent[2][4]).toEqual({ ...vector(24), values: [24, 0.5] });
});

it("reads any number of vectors, 20 at a time", async () => {
  const { index, call } = fake((_, { ids }) => ({
    vectors: ids.map((id: string) => ({ id })),
  }));
  const ids = Array.from({ length: 45 }, (_, i) => `v${i}`);
  expect((await index.getByIds(ids)).map(({ id }) => id)).toEqual(ids);
  expect(call).toHaveBeenCalledTimes(3);
});

it("returns the matches, and fails for a wrong answer", async () => {
  const matches = [{ id: "a", score: 1 }];
  const good = fake(() => ({ matches, count: 1 }));
  const options = { topK: 5, filter: { world_id: "w" } };
  expect(await good.index.query([1], options)).toEqual({ matches, count: 1 });
  expect(JSON.parse(good.call.mock.calls[0][2]!)).toEqual({
    vector: [1],
    options,
  });
  const bad = fake(() => ({ matches: "all" }));
  const wrong = { reason: "unreachable" };
  await expect(bad.index.query([1])).rejects.toMatchObject(wrong);
  await expect(bad.index.getByIds(["a"])).rejects.toMatchObject(wrong);
  const words = fake(() => ({ matches: ["a"] }));
  await expect(words.index.query([1])).rejects.toMatchObject(wrong);
});

it("says whether Vectorize refused, or nobody answered", async () => {
  const failing = (code: "VECTOR_ERROR" | "UNREACHABLE") =>
    connectorVectors({
      call: async () => {
        throw new ConnectorFailure(code, "text");
      },
    } as never as ConnectorClient).deleteByIds(["a"]);
  await expect(failing("VECTOR_ERROR")).rejects.toThrow("text");
  await expect(failing("UNREACHABLE")).rejects.toMatchObject({
    reason: "unreachable",
  });
});

describe("a request that takes too much CPU", () => {
  /** An index whose Worker can handle `most` items, behind the real client. */
  async function limited(most: number) {
    const { privateKey: key } = (await crypto.subtle.generateKey(
      "Ed25519",
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const sizes: number[] = [];
    const done: string[] = [];
    vi.stubGlobal("setTimeout", (run: () => void) => queueMicrotask(run));
    vi.stubGlobal("fetch", async (_: string, { body }: { body: string }) => {
      const { ids, vectors } = JSON.parse(body);
      const items: string[] = ids ?? vectors?.map(({ id }: any) => id) ?? [""];
      sizes.push(items.length);
      // Cloudflare's own page, without the connector's header.
      if (items.length > most) {
        return new Response("error code: 1102", { status: 503 });
      }
      done.push(...items);
      const found = items.map((id) => ({ id }));
      return Response.json(
        { mutationId: `m${done.length}`, ...(ids && { vectors: found }) },
        { headers: { "X-Wazoo-Connector": "1" } },
      );
    });
    const access = { address: "https://a.b.workers.dev" };
    const client = new ConnectorClient(
      async () => ({ ...access, signing: { id: "k1", key } }),
      "sto_a",
    );
    return { index: connectorVectors(client), sizes, done };
  }
  const idsOf = (count: number) =>
    Array.from({ length: count }, (_, i) => `v${i}`);
  afterEach(() => vi.unstubAllGlobals());

  it("is halved at once, and the rest is sent in the smaller size", async () => {
    const { index, sizes, done } = await limited(5);
    const vectors = Array.from({ length: 23 }, (_, i) => vector(i));
    const result = await index.upsert(vectors as never);
    expect(sizes).toEqual([10, 5, 5, 5, 5, 3]);
    expect(done).toEqual(idsOf(23));
    expect(result).toEqual({ mutationId: "m23" });
  });

  it("is halved down to one, with all vectors read in their order", async () => {
    const { index, sizes } = await limited(1);
    const ids = idsOf(21);
    const found = await index.getByIds(ids);
    expect(found.map(({ id }) => id)).toEqual(ids);
    expect(sizes).toEqual([20, 10, 5, 3, 2, ...ids.map(() => 1)]);
  });

  it("deletes all in one request, or in halves", async () => {
    const whole = await limited(100);
    await whole.index.deleteByIds(idsOf(100));
    expect(whole.sizes).toEqual([100]);
    const { index, sizes, done } = await limited(50);
    const result = await index.deleteByIds(idsOf(99));
    expect(sizes).toEqual([99, 50, 49]);
    expect(done).toEqual(idsOf(99));
    expect(result).toEqual({ mutationId: "m99" });
  });

  it("fails as before when even one vector is too much", async () => {
    const { index, sizes } = await limited(0);
    const error = await index.getByIds(idsOf(20)).catch((e: Error) => e);
    expect(error).toMatchObject({
      reason: "unreachable",
      cause: { code: "CPU_LIMIT" },
    });
    // Only a single one is repeated, and the other vectors are not tried.
    expect(sizes).toEqual([20, 10, 5, 3, 2, 1, 1, 1]);
    sizes.length = 0;
    await expect(index.query([1])).rejects.toMatchObject({
      reason: "unreachable",
    });
    expect(sizes).toEqual([1, 1, 1]);
  });

  it("is repeated in the same size when its answer was lost", async () => {
    const { index, sizes } = await limited(20);
    const { fetch } = globalThis;
    let lost = false;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
      const response = await fetch(...args);
      if (lost) return response;
      lost = true;
      throw new TypeError("connection lost");
    });
    expect(await index.getByIds(idsOf(20))).toHaveLength(20);
    expect(sizes).toEqual([20, 20]);
  });

  it("is not halved after another failure", async () => {
    const { index, call } = fake(() => {
      throw new ConnectorFailure("DAILY_LIMIT");
    });
    await expect(index.deleteByIds(["a", "b"])).rejects.toMatchObject({
      reason: "limit",
    });
    expect(call).toHaveBeenCalledTimes(1);
  });
});
