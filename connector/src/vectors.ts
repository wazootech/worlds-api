import { ConnectorError, messageOf } from "./errors";

type Body = Record<string, unknown>;

/** Vectorize may return typed arrays, which JSON would write as objects. */
function withPlainValues<T extends { values?: ArrayLike<number> }>(items: T[]) {
  return items.map((item) =>
    item.values ? { ...item, values: Array.from(item.values) } : item,
  );
}

function list<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  throw new ConnectorError("INVALID_REQUEST", "Not a list");
}

const OPERATIONS = {
  query: async (index: Vectorize, { vector, options }: Body) => {
    const { matches, count } = await index.query(
      list<number>(vector),
      (options ?? {}) as VectorizeQueryOptions,
    );
    return { matches: withPlainValues(matches), count };
  },
  get: async (index: Vectorize, { ids }: Body) => ({
    vectors: withPlainValues(await index.getByIds(list<string>(ids))),
  }),
  upsert: async (index: Vectorize, { vectors }: Body) => {
    const { mutationId } = await index.upsert(list<VectorizeVector>(vectors));
    return { mutationId };
  },
  delete: async (index: Vectorize, { ids }: Body) => {
    const { mutationId } = await index.deleteByIds(list<string>(ids));
    return { mutationId };
  },
};

/** VectorOperation is the last part of a vector address. */
export type VectorOperation = keyof typeof OPERATIONS;

/** runVectors passes one operation on to the user's index. */
export async function runVectors(
  index: Vectorize | undefined,
  operation: VectorOperation,
  body: Body,
): Promise<Response> {
  if (!index) {
    throw new ConnectorError("NO_VECTOR_INDEX", "No index is connected");
  }
  try {
    return Response.json(await OPERATIONS[operation](index, body));
  } catch (error) {
    if (error instanceof ConnectorError) throw error;
    // Its own text can repeat an ID or a filter.
    const code = /\(code = (\d+)\)/.exec(messageOf(error))?.[1];
    const message = "Vectorize refused the operation";
    throw new ConnectorError(
      "VECTOR_ERROR",
      code ? `${message} (code ${code})` : message,
    );
  }
}
