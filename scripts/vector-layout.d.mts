/** Types of scripts/vector-layout.mjs, the per-model vector layout migration. */

/** D1Query runs one statement and returns its rows. */
export type D1Query = (
  sql: string,
  params: unknown[],
) => Promise<Array<Record<string, unknown>>>;

/** StoredVector is a vector as Vectorize returns and accepts it. */
export interface StoredVector {
  id: string;
  values: ArrayLike<number>;
  metadata?: Record<string, string>;
}

/** VectorizeClient is the Vectorize surface the migration uses. */
export interface VectorizeClient {
  getByIds(ids: string[]): Promise<StoredVector[]>;
  upsert(vectors: StoredVector[]): Promise<unknown>;
  deleteByIds(ids: string[]): Promise<unknown>;
}

/** MigrationReport counts what one world's run found and did. */
export interface MigrationReport {
  worldId: string;
  chunks: number;
  found: number;
  copied: number;
  deleted: number;
}

/** legacyVectorId is a chunk vector's id from before per-model ids. */
export function legacyVectorId(
  worldId: string,
  resultId: string,
): Promise<string>;

/** listMigratableWorlds lists worlds to move and worlds skipped for a model change. */
export function listMigratableWorlds(d1: D1Query): Promise<{
  worlds: Array<{ worldId: string; modelId: string }>;
  skipped: string[];
}>;

/** migrateWorld counts, copies, or deletes copied old vectors of one world. */
export function migrateWorld(options: {
  d1: D1Query;
  vectorize: VectorizeClient;
  worldId: string;
  modelId: string;
  mode: string;
}): Promise<MigrationReport>;
