import type { FactStore } from "@/lib/fact-store/types";
import { WorldDatabaseUnavailableError } from "@/lib/fact-store/unavailable";
import { ConnectorFailure, parseAnswer } from "./answer";
import type { ConnectorClient } from "./client";
import { asDatabaseError } from "./database";

type Index = NonNullable<FactStore["vectorize"]>;

/**
 * Vectors in one request, of 1,536 numbers each. Writing about 20 took 9 to 11 ms
 * of CPU on a real Workers Free account, which allows 10. Reading 20 takes about
 * 80% of that, by our estimate. Vectorize would allow 20.
 */
const READ_AT_ONCE = 10;
const WRITTEN_AT_ONCE = 10;

/** asIndexError turns a failure into what users of a Vectorize binding expect. */
function asIndexError(error: unknown): unknown {
  if (error instanceof ConnectorFailure && error.code === "VECTOR_ERROR") {
    return new Error(error.message, { cause: error });
  }
  return asDatabaseError(error);
}

/**
 * connectorVectors does what a Vectorize binding does, for what we use of it. An
 * index can't tell whose it is, and asking the database would be one more request
 * each time. It is safe without: a hit counts only if the database, which is
 * checked, has its fact, and vectors are stored only after a write to it.
 */
export function connectorVectors(client: ConnectorClient): Index {
  const call = async (operation: string, body: unknown, splits = false) => {
    const path = `/v1/vectors/${operation}`;
    const text = JSON.stringify(body);
    return parseAnswer(await client.call("POST", path, text, { splits }));
  };
  /**
   * Sends the items in batches, and yields each answer in their order. A batch
   * that takes too much CPU is halved, down to one item. The rest then goes in
   * the smaller size too, so few requests fail: at most 4 for a batch of 10.
   */
  async function* inBatches<T>(
    operation: string,
    items: readonly T[],
    size: number,
    bodyOf: (some: T[]) => unknown,
  ) {
    let at = 0;
    while (at < items.length) {
      const some = items.slice(at, at + size);
      const splits = some.length > 1;
      let answer: Record<string, unknown>;
      try {
        answer = await call(operation, bodyOf(some), splits);
      } catch (error) {
        const tooMuch =
          error instanceof ConnectorFailure && error.code === "CPU_LIMIT";
        if (!splits || !tooMuch) throw asIndexError(error);
        size = Math.ceil(some.length / 2);
        continue;
      }
      yield answer;
      at += some.length;
    }
  }
  /** Sends changes in batches, and returns the ID of the last one. */
  const change = async <T>(...batches: Parameters<typeof inBatches<T>>) => {
    let mutationId: unknown;
    for await (const answer of inBatches(...batches)) ({ mutationId } = answer);
    return { mutationId };
  };
  const idsOf = (ids: string[]) => ({ ids });
  /** A list of objects. An empty one instead would hide that search is broken. */
  const list = (value: unknown): object[] => {
    const isList =
      Array.isArray(value) &&
      value.every((item) => typeof item === "object" && item !== null);
    if (isList) return value;
    throw new WorldDatabaseUnavailableError("unreachable");
  };
  const index = {
    async query(vector: ArrayLike<number>, options: unknown) {
      const values = Array.from(vector);
      const body = { vector: values, options };
      const answer = await call("query", body).catch((error: unknown) => {
        throw asIndexError(error);
      });
      const matches = list(answer.matches);
      return { matches, count: matches.length };
    },
    async getByIds(ids: string[]) {
      const found: object[] = [];
      const answers = inBatches("get", ids, READ_AT_ONCE, idsOf);
      for await (const { vectors } of answers) found.push(...list(vectors));
      return found;
    },
    upsert: (vectors: Array<{ values: ArrayLike<number> }>) =>
      change("upsert", vectors, WRITTEN_AT_ONCE, (some) => ({
        vectors: some.map((vector) => ({
          ...vector,
          values: Array.from(vector.values),
        })),
      })),
    /** All in one request, unless that takes too much CPU. */
    deleteByIds: (ids: string[]) => change("delete", ids, ids.length, idsOf),
  };
  return index as unknown as Index;
}
