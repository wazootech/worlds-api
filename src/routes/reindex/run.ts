import type { Context } from "hono";
import type { ReindexResponse } from "@wazootech/worlds-sdk/search-index";
import type { Env } from "@/env";
import {
  clearSdkCacheForWorld,
  getWorldSdk,
  type resolveWorldDatabase,
} from "@/lib/world-db";
import { respond } from "@/lib/respond";
import type { Added } from "@/lib/world-storage";
import { getWorldState } from "@/lib/embeddings/store";
import { noteWrite } from "@/lib/embeddings/missed-vectors";
import { canEmbedForReindex } from "@/lib/embeddings/service";
import { planReindexWindow } from "@/lib/embeddings/reindex-window";
import {
  cleanupWorldVectors,
  type VectorCleanupReport,
} from "@/lib/embeddings/vectors";
import {
  embeddingFailureOf,
  embeddingFailureResponse,
} from "@/lib/embeddings/failure";
import { stateAfterFailedReindex } from "./failure-state";
import { stateRecorder } from "./record-state";
import { readVectorSync, vectorSyncFailed, withCleanup } from "./vector-sync";

type WorldRef = NonNullable<Awaited<ReturnType<typeof resolveWorldDatabase>>>;

export async function runReindex(
  c: Context,
  env: Env,
  ref: WorldRef,
  worldId: string,
  added: Added,
) {
  try {
    // Repair first: vectors of chunk rows whose quads were deleted must
    // not survive a reindex (a failure here stays findable by a retry).
    let cleanup: VectorCleanupReport;
    try {
      cleanup = await cleanupWorldVectors(env, ref, "orphans");
    } catch (error) {
      console.warn("orphan vector cleanup failed before reindex", {
        worldId,
        reason: error instanceof Error ? error.name : "unknown",
      });
      cleanup = {
        enabled: true,
        attempted: 0,
        deleted: 0,
        failed: 1,
        incomplete: false,
        orphanChunkRows: 0,
        errors: ["cleanup: failed"],
      };
    }

    const previous = await getWorldState(env, worldId).catch(() => null);
    const cursor =
      previous?.model === ref.embeddingModel
        ? (previous.reindex_cursor ?? null)
        : null;
    const plan = (await canEmbedForReindex(env, ref))
      ? await planReindexWindow(env, ref, cursor)
      : ({ windowed: false } as const);

    const { recordState, recordFailure, recordInterrupted, finish } =
      await stateRecorder(env, ref, previous);

    // A resumed pass whose previous window was the last: nothing is left
    // to embed, only the state transition (and any cleanup failure).
    if (plan.windowed && plan.subjects.length === 0) {
      const synced = withCleanup(undefined, cleanup);
      const bad = vectorSyncFailed(synced);
      if (bad) await recordState("stale", null);
      return respond(c, {
        ok: true,
        status: bad ? "completed_with_vector_errors" : await finish(),
        processedQuadCount: 0,
        chunkRowCount: 0,
        ...(synced && { vectorSync: synced }),
      });
    }

    // Record that this world may now hold vectors before any are written,
    // so a crash mid-run cannot leave vectors that cleanup would not find.
    if (!previous && (await canEmbedForReindex(env, ref))) {
      await recordState("stale", null);
    }

    const sdk = await getWorldSdk(env, ref, undefined, {
      forReindex: true,
      plan: added,
      ...(plan.windowed && { includeSubjects: plan.subjects }),
    });
    if (typeof sdk.reindex !== "function") {
      throw new Error("Configured Worlds SDK does not support reindexing");
    }
    let report: ReindexResponse;
    try {
      report = (await sdk.reindex()) as unknown as ReindexResponse;
    } catch (error) {
      const failure = embeddingFailureOf(error);
      if (!failure) {
        // For example a database error, after the old index was cleared.
        await recordInterrupted();
        throw error;
      }
      // The embedder threw (outage, wrong-length vectors). Never `ready`. A
      // windowed pass wrote nothing for this window, and keeps its cursor so
      // the next call retries it. A full one may have cleared the index.
      console.warn("reindex embedding failure", { worldId, ...failure });
      const next = stateAfterFailedReindex(previous, plan.windowed, 0);
      if (plan.windowed) await recordState(next, cursor);
      else await recordFailure(next, null);
      return embeddingFailureResponse(c, failure);
    }
    const vectorSync = withCleanup(readVectorSync(report), cleanup);
    const failed = vectorSyncFailed(vectorSync);

    // Reconcile embedding state from what the engine actually wrote:
    // ready only with zero failures, partial once some vectors landed. A
    // failed state write leaves the world as it was, never a 500.
    let status: "completed" | "in_progress" = "completed";
    if (vectorSync?.enabled) {
      if (plan.windowed && !failed && !plan.done) {
        // Window finished cleanly with more to go: keep the state (a
        // stale world must not claim partial while old-model vectors
        // remain) and store where to resume.
        await recordState(previous?.state ?? "stale", plan.lastSubject);
        return respond(c, {
          ok: true,
          status: "in_progress",
          processedQuadCount: report.processedQuadCount,
          chunkRowCount: report.chunkRowCount,
          vectorSync,
          continuation: { remainingChunksEstimate: plan.remaining },
        });
      }
      if (!failed) {
        status = await finish();
      } else {
        // A windowed pass keeps its cursor: the next call retries this same
        // window and never re-embeds the windows already finished.
        const next = stateAfterFailedReindex(
          previous,
          plan.windowed,
          vectorSync.upserted,
        );
        await recordFailure(next, plan.windowed ? cursor : null);
      }
    } else {
      // The new index has no vectors, for example because the key is invalid.
      await noteWrite(env, ref, undefined);
    }
    return respond(c, {
      ok: true,
      status: failed ? "completed_with_vector_errors" : status,
      processedQuadCount: report.processedQuadCount,
      chunkRowCount: report.chunkRowCount,
      ...(vectorSync && { vectorSync }),
    });
  } finally {
    clearSdkCacheForWorld(worldId);
  }
}
