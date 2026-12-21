/**
 * Moves a world's Vectorize vectors to the per-model layout of
 * `@wazootech/worlds-cloudflare` 0.16.8 (worlds-sdk-ts#411) without embedding
 * anything again: each stored vector is read under its old id and written
 * again under `<old id>.<model key>` with a `model_key` metadata tag. Old
 * vectors are deleted in a later, separate run, and only once their copy is
 * readable: Vectorize applies writes asynchronously.
 *
 * The clients are injected so tests run on fakes and the command line runs
 * on the Cloudflare REST API (scripts/migrate-vector-layout.mjs).
 */
import { modelKey } from "@wazootech/worlds-sdk";
import { buildSearchResultId } from "@wazootech/worlds-cloudflare";

/** Vectorize reads at most 20 ids per call. */
const READ_BATCH = 20;
/** Chunk rows per D1 page. */
const PAGE_SIZE = 200;

/**
 * legacyVectorId mirrors physicalVectorId in src/lib/embeddings/vectors:
 * `v.` + base64url(SHA-256(`${worldId}\u0000${resultId}`)).
 */
export async function legacyVectorId(worldId, resultId) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${worldId}\u0000${resultId}`),
  );
  const base64 = Buffer.from(digest).toString("base64");
  return `v.${base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/**
 * listMigratableWorlds returns the worlds whose stored vectors were embedded
 * with the model they use now, and the worlds skipped because they changed
 * model since (their reindex writes the new layout).
 */
export async function listMigratableWorlds(d1) {
  const rows = await d1(
    `SELECT w.world_id, w.embedding_model, s.model FROM worlds w
       JOIN world_embedding_state s ON s.world_id = w.world_id
      ORDER BY w.world_id`,
    [],
  );
  const worlds = [];
  const skipped = [];
  for (const row of rows) {
    if (row.model === row.embedding_model) {
      worlds.push({ worldId: row.world_id, modelId: row.model });
    } else {
      skipped.push(row.world_id);
    }
  }
  return { worlds, skipped };
}

/**
 * migrateWorld moves one world's vectors, in one of three modes:
 *
 * - `count`: reads only, and counts the chunks and old vectors found.
 * - `copy`: writes each old vector found again under its per-model id. Safe
 *   to run again: copies overwrite copies.
 * - `delete-old`: deletes each old vector whose copy it can read back, and
 *   keeps the others for a later run.
 */
export async function migrateWorld({ d1, vectorize, worldId, modelId, mode }) {
  if (!["count", "copy", "delete-old"].includes(mode)) {
    throw new Error(`unknown mode: ${mode}`);
  }
  const key = modelKey(modelId);
  const report = { worldId, chunks: 0, found: 0, copied: 0, deleted: 0 };
  let after = -1;
  for (;;) {
    const rows = await d1(
      `SELECT chunk_id, subject, predicate, graph, value FROM chunks
        WHERE world_id = ? AND vector IS NOT NULL AND chunk_id > ?
        ORDER BY chunk_id LIMIT ${PAGE_SIZE}`,
      [worldId, after],
    );
    if (rows.length === 0) break;
    after = rows[rows.length - 1].chunk_id;
    report.chunks += rows.length;
    const oldIds = await Promise.all(
      rows.map(async (row) =>
        legacyVectorId(
          worldId,
          await buildSearchResultId({
            subject: row.subject,
            predicate: row.predicate,
            graph: row.graph,
            text: row.value,
          }),
        ),
      ),
    );
    const found = await readAll(vectorize, oldIds);
    report.found += found.length;
    if (mode === "copy" && found.length > 0) {
      await vectorize.upsert(
        found.map((vector) => ({
          id: `${vector.id}.${key}`,
          values: [...vector.values],
          metadata: { ...vector.metadata, model_key: key },
        })),
      );
      report.copied += found.length;
    }
    if (mode === "delete-old" && found.length > 0) {
      const copied = new Set(
        (await readAll(vectorize, found.map((v) => `${v.id}.${key}`))).map(
          (vector) => vector.id,
        ),
      );
      const done = found
        .map((vector) => vector.id)
        .filter((id) => copied.has(`${id}.${key}`));
      if (done.length > 0) await vectorize.deleteByIds(done);
      report.deleted += done.length;
    }
    if (rows.length < PAGE_SIZE) break;
  }
  return report;
}

async function readAll(vectorize, ids) {
  const reads = [];
  for (let at = 0; at < ids.length; at += READ_BATCH) {
    reads.push(vectorize.getByIds(ids.slice(at, at + READ_BATCH)));
  }
  return (await Promise.all(reads)).flat();
}
