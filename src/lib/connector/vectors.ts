import type { FactStore } from "@/lib/fact-store/types";
import { WorldDatabaseUnavailableError } from "@/lib/fact-store/unavailable";
import { ConnectorFailure, parseAnswer } from "./answer";
import type { ConnectorClient } from "./client";
import { asDatabaseError } from "./database";

type Index = NonNullable<FactStore["vectorize"]>;

/** The most vectors that one request reads, from Vectorize's limits. */
const READ_AT_ONCE = 20;
/**
 * Vectors in one request, of 1,536 numbers each. About 20 took 9 to 11 ms of CPU
 * on a real Workers Free account, which allows 10.
 */
const WRITTEN_AT_ONCE = 10;

function* slices<T>(items: readonly T[], size: number) {
  for (let at = 0; at < items.length; at += size) {
    yield items.slice(at, at + size);
  }
}

/**
 * connectorVectors does what a Vectorize binding does, for what we use of it. An
 * index can't tell whose it is, and asking the database would be one more request
 * each time. It is safe without: a hit counts only if the database, which is
 * checked, has its fact, and vectors are stored only after a write to it.
 */
export function connectorVectors(client: ConnectorClient): Index {
  const call = async (operation: string, body: unknown) => {
    const path = `/v1/vectors/${operation}`;
    try {
      return parseAnswer(await client.call("POST", path, JSON.stringify(body)));
    } catch (error) {
      if (error instanceof ConnectorFailure && error.code === "VECTOR_ERROR") {
        throw new Error(error.message, { cause: error });
      }
      throw asDatabaseError(error);
    }
  };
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
      const answer = await call("query", { vector: values, options });
      const matches = list(answer.matches);
      return { matches, count: matches.length };
    },
    async getByIds(ids: string[]) {
      const found: object[] = [];
      for (const some of slices(ids, READ_AT_ONCE)) {
        found.push(...list((await call("get", { ids: some })).vectors));
      }
      return found;
    },
    async upsert(vectors: Array<{ values: ArrayLike<number> }>) {
      let mutationId: unknown;
      for (const some of slices(vectors, WRITTEN_AT_ONCE)) {
        const plain = some.map((vector) => ({
          ...vector,
          values: Array.from(vector.values),
        }));
        ({ mutationId } = await call("upsert", { vectors: plain }));
      }
      return { mutationId };
    },
    deleteByIds: (ids: string[]) => call("delete", { ids }),
  };
  return index as unknown as Index;
}
