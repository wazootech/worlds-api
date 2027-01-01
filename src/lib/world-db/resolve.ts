import type { Env } from "@/env";
import { queryOne } from "@/lib/db";
import type { WorldPlace } from "@/lib/fact-store";
import { clampInference, type InferenceSetting } from "@/lib/inference";
import { withSchema } from "@/lib/schema-recovery";
import { PLACE_COLUMNS, PLACE_JOIN, placeOf, type PlaceRow } from "./place";

/**
 * Per-world database reference: where the world's facts are, and the metadata
 * needed to initialize the SDK. Every world is filtered by world_id, whichever
 * database it is in.
 */
export type WorldDatabaseRef = WorldPlace & {
  namespace: string;
  embeddingModel: string;
  chunkSize: number;
  topK: number;
  minScore: number;
  /** Per-world OWL 2 RL inference setting; absent means off. */
  inference?: InferenceSetting;
  /** Whether the world keeps provenance; absent means off. */
  provenance?: boolean;
  /**
   * Whether the world's model has a key and usable vectors, so that writes and
   * searches use it; absent means they don't.
   */
  embeds?: boolean;
  /** Whether writes are checked against the world's SHACL shapes; absent means they are. */
  shacl?: boolean;
};

type WorldMetadataRow = PlaceRow & {
  namespace: string;
  embedding_model: string;
  chunk_size: number;
  top_k: number;
  min_score: number;
  inference_enabled: number | null;
  inference_graphs: string | null;
  inference_max_asserted_quads: number | null;
  provenance_enabled: number | null;
  shacl_enabled: number | null;
  embeds: number | null;
};

/**
 * 1 for a world whose vectors are in use. The state comes first (CROSS JOIN
 * keeps the order), so a world without one costs no read of a key.
 */
const EMBEDS = `(SELECT 1 FROM world_embedding_state es CROSS JOIN embedding_credentials ec
              WHERE es.world_id = w.world_id AND es.model = w.embedding_model
                AND es.state IN ('ready', 'partial')
                AND ec.namespace = w.namespace AND ec.status = 'active'
                AND ec.provider = substr(w.embedding_model, 1, instr(w.embedding_model, '/') - 1))`;

/**
 * Resolves a world's metadata by its canonical world_id. Only worlds in an
 * active state are reachable by the data plane; suspended or deleted worlds
 * resolve to null and routes reject with NOT_FOUND.
 */
export async function resolveWorldDatabase(
  env: Env,
  worldId: string,
): Promise<WorldDatabaseRef | null> {
  const find = () =>
    queryOne<WorldMetadataRow>(
      env.DB,
      `SELECT ${PLACE_COLUMNS}, w.namespace, w.embedding_model, w.chunk_size, w.top_k, w.min_score,
            i.enabled AS inference_enabled, i.graphs AS inference_graphs,
            i.max_asserted_quads AS inference_max_asserted_quads,
            p.enabled AS provenance_enabled, s.enabled AS shacl_enabled,
            ${EMBEDS} AS embeds
     FROM worlds w LEFT JOIN world_inference i ON i.world_id = w.world_id
     LEFT JOIN world_provenance p ON p.world_id = w.world_id
     LEFT JOIN world_shacl s ON s.world_id = w.world_id
     ${PLACE_JOIN}
     WHERE w.world_id = ? AND w.state = 'active'`,
      [worldId],
    );
  const row = await withSchema(env.DB, find);
  if (!row) return null;
  return {
    ...placeOf(row),
    namespace: row.namespace,
    embeddingModel: row.embedding_model,
    chunkSize: row.chunk_size,
    topK: row.top_k,
    minScore: row.min_score,
    ...(Number(row.provenance_enabled) === 1 && { provenance: true }),
    ...(Number(row.embeds) === 1 && { embeds: true }),
    ...(row.shacl_enabled != null && {
      shacl: Number(row.shacl_enabled) === 1,
    }),
    ...(row.inference_enabled != null && {
      inference: clampInference({
        enabled: Number(row.inference_enabled) === 1,
        ...(row.inference_graphs && {
          graphs: row.inference_graphs as "per-graph" | "union",
        }),
        ...(row.inference_max_asserted_quads != null && {
          maxAssertedQuads: Number(row.inference_max_asserted_quads),
        }),
      }),
    }),
  };
}
