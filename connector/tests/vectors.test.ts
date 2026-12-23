import { expect, it, vi } from "vitest";
import { errorResponse } from "../src/errors";
import { runVectors, type VectorOperation } from "../src/vectors";

/** Miniflare has no Vectorize, so this stands in for the binding. */
const index = {
  query: vi.fn(async () => ({
    count: 1,
    matches: [{ id: "a", score: 0.9, values: new Float32Array([0.5, 1]) }],
  })),
  getByIds: vi.fn(async () => [
    {
      id: "a",
      values: new Float32Array([0.5, 1]),
      metadata: { world_id: "w" },
    },
  ]),
  upsert: vi.fn(async () => ({ mutationId: "m1", ids: ["a"] })),
  deleteByIds: vi.fn(async () => ({ mutationId: "m2", ids: ["a"] })),
};

async function run(operation: VectorOperation, body: Record<string, unknown>) {
  const binding = index as unknown as Vectorize;
  const answer = await runVectors(binding, operation, body).catch(
    errorResponse,
  );
  return { status: answer.status, json: (await answer.json()) as unknown };
}

it("passes a query on, and returns its vectors as lists", async () => {
  const options = { topK: 50, filter: { world_id: "w" } };
  const { json } = await run("query", { vector: [1, 2], options });
  expect(index.query).toHaveBeenCalledWith([1, 2], options);
  const matches = [{ id: "a", score: 0.9, values: [0.5, 1] }];
  expect(json).toEqual({ count: 1, matches });
});

it("reads, stores and deletes vectors", async () => {
  expect((await run("get", { ids: ["a"] })).json).toEqual({
    vectors: [{ id: "a", values: [0.5, 1], metadata: { world_id: "w" } }],
  });
  const vectors = [{ id: "a", values: [1, 2] }];
  expect((await run("upsert", { vectors })).json).toEqual({ mutationId: "m1" });
  expect(index.upsert).toHaveBeenCalledWith(vectors);
  expect((await run("delete", { ids: ["a"] })).json).toEqual({
    mutationId: "m2",
  });
  expect(index.deleteByIds).toHaveBeenCalledWith(["a"]);
});

it("returns only the number of an error, and refuses other bodies", async () => {
  index.upsert.mockRejectedValueOnce(
    new Error("VECTOR_UPSERT_ERROR (code = 40008): bad vector urn:Turin"),
  );
  const failed = await run("upsert", { vectors: [] });
  expect(failed).toMatchObject({
    status: 500,
    json: {
      error: {
        code: "VECTOR_ERROR",
        message: "Vectorize refused the operation (code 40008)",
      },
    },
  });
  expect((await run("get", { ids: "a" })).status).toBe(400);
});
