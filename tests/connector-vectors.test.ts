import { expect, it, vi } from "vitest";
import type { ConnectorClient } from "@/lib/connector/client";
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
  await index.upsert(Array.from({ length: 60 }, (_, i) => vector(i)) as never);
  expect(sent.map((vectors) => vectors.length)).toEqual([25, 25, 10]);
  expect(sent[2][9]).toEqual({ ...vector(59), values: [59, 0.5] });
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
