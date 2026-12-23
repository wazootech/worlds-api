import type { Quad } from "@rdfjs/types";
import type { Env } from "@/env";
import { sha256Hex } from "@/lib/crypto";
import { query } from "@/lib/db";
import { getWorldState } from "@/lib/embeddings/store";
import { hasText } from "@/lib/embeddings/vector-coverage";
import { VECTOR_BYTES, vectorLine } from "@/lib/embeddings/vector-lines";
import type { WorldDatabaseRef } from "@/lib/world-db";
import { serializeRdf } from "./export-formats";
import type { ExportPage } from "./export-page";
import { readQuads } from "./export-rows";

type D1Database = import("@cloudflare/workers-types").D1Database;

/** How many vectors one read returns: about 1.2 MB, as hexadecimal text. */
const READ_VECTORS = 100;

/**
 * vectorsMissing says why a world's vectors can't be exported, or returns
 * undefined when every indexed text has one of the world's current model.
 */
export async function vectorsMissing(
  env: Env,
  db: D1Database,
  { worldId, embeddingModel }: WorldDatabaseRef,
): Promise<string | undefined> {
  const state = await getWorldState(env, worldId);
  const ready = state?.state === "ready" && state.model === embeddingModel;
  const gap = ready && (await hasText(db, worldId, { withoutVector: true }));
  return ready && !gap
    ? undefined
    : `This world has no complete set of vectors from ${embeddingModel}. Reindex it first, or export without vectors.`;
}

interface ChunkVector {
  /** The ID of the fact whose text it is. */
  quadId: string;
  textHash: string;
  hex: string;
}

/** readVectors reads the vectors of some facts, in the order of their IDs. */
async function* readVectors(
  db: D1Database,
  worldId: string,
  quadIds: string[],
): AsyncGenerator<ChunkVector[]> {
  // First without the vectors, so that sorting doesn't have to hold them.
  const chunks = await query<{ id: number; quadId: string }>(
    db,
    `SELECT chunk_id AS id, quad_id AS quadId FROM chunks
     WHERE world_id = ? AND quad_id IN (SELECT value FROM json_each(?))
       AND length(vector) = ? ORDER BY quad_id, chunk_id`,
    [worldId, JSON.stringify(quadIds), VECTOR_BYTES],
  );
  for (let i = 0; i < chunks.length; i += READ_VECTORS) {
    const ids = chunks.slice(i, i + READ_VECTORS).map(({ id }) => id);
    const rows = await query<{ quadId: string; value: string; hex: string }>(
      db,
      `SELECT quad_id AS quadId, value, hex(vector) AS hex FROM chunks
       WHERE chunk_id IN (SELECT value FROM json_each(?))
       ORDER BY quad_id, chunk_id`,
      [JSON.stringify(ids)],
    );
    yield await Promise.all(
      rows.map(async ({ quadId, value, hex }) => ({
        quadId,
        textHash: await sha256Hex(value),
        hex,
      })),
    );
  }
}

/** readFacts reads the facts of a page in parts, with their IDs. */
async function* readFacts(
  db: D1Database,
  { first, firstIds, rest }: ExportPage,
): AsyncGenerator<{ quads: Quad[]; ids: string[] }> {
  yield { quads: first, ids: firstIds };
  let after = rest?.after;
  let more = rest !== undefined;
  while (more) {
    const read = await readQuads(db, { ...rest!, after });
    yield read;
    ({ last: after, more } = read);
  }
}

/**
 * factsWithVectors writes the facts of a page as N-Quads, each followed by the
 * vectors of its text: one for each chunk that search indexes.
 */
export async function* factsWithVectors(
  db: D1Database,
  page: ExportPage,
  { worldId, embeddingModel }: WorldDatabaseRef,
  onExported: (quads: number) => void,
): AsyncGenerator<string, void, undefined> {
  for await (const { quads, ids } of readFacts(db, page)) {
    onExported(quads.length);
    let written = 0;
    /** Writes the facts up to the one with this ID, or all that are left. */
    const factsThrough = (last?: string) => {
      const start = written;
      while (
        written < ids.length &&
        (last === undefined || ids[written]! <= last)
      ) {
        written++;
      }
      return serializeRdf("application/n-quads", quads.slice(start, written));
    };
    for await (const vectors of readVectors(db, worldId, ids)) {
      const lines = vectors.map(
        ({ quadId, textHash, hex }) =>
          factsThrough(quadId) + vectorLine(embeddingModel, textHash, hex),
      );
      if (lines.length > 0) yield lines.join("");
    }
    const left = factsThrough();
    if (left) yield left;
  }
}
