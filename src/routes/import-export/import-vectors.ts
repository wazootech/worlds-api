import type { Context } from "hono";
import type { Env } from "@/env";
import { canEmbedForReindex } from "@/lib/embeddings/service";
import {
  expectVectors,
  forgetExpected,
  getWorldState,
  setWorldState,
} from "@/lib/embeddings/store";
import { hasText } from "@/lib/embeddings/vector-coverage";
import {
  readVectorLines,
  vectorLookup,
  VectorsError,
} from "@/lib/embeddings/vector-lines";
import { vectorsUnusable } from "@/lib/embeddings/vectors-unusable";
import { respondError } from "@/lib/error-response";
import { factStore } from "@/lib/fact-store";
import { findCause } from "@/lib/find-cause";
import {
  clearSdkCacheForWorld,
  getWorldSdk,
  type WorldDatabaseRef,
} from "@/lib/world-db";
import type { WorldSdk } from "./import-branches";

/**
 * importWithVectors runs an import that takes its vectors from `data` and never
 * asks the embedding service. Every text it adds needs a vector there.
 *
 * The world must be ready for semantic search, or have no text yet: then it is
 * ready afterwards. Any other world has text whose vectors are missing or from
 * another model, which only a reindex can repair.
 */
export async function importWithVectors(
  c: Context,
  env: Env,
  ref: WorldDatabaseRef,
  data: string,
  run: (client: WorldSdk) => Promise<Response>,
): Promise<Response> {
  if (!(await canEmbedForReindex(env, ref))) {
    return respondError(c, {
      code: "EMBEDDING_CREDENTIAL_REQUIRED",
      message: `Semantic search with ${ref.embeddingModel} needs an embedding key in this namespace. Set one, or import without vectors.`,
    });
  }
  try {
    const embedder = vectorLookup(readVectorLines(data, ref.embeddingModel));
    // First, because it creates the tables of an empty database.
    const client = await getWorldSdk(env, ref, undefined, { embedder });
    const state = await getWorldState(env, ref.worldId);
    if (state?.state === "ready" && state.model === ref.embeddingModel) {
      return await run(client);
    }
    if (await hasText(factStore(env, ref).db, ref.worldId)) {
      throw new VectorsError("The world has text without usable vectors.");
    }
    return await firstVectors(env, ref, state !== null, () => run(client));
  } catch (error) {
    // The engine wraps what its embedder throws.
    const reason = findCause(error, VectorsError);
    if (!reason) throw error;
    return respondError(
      c,
      vectorsUnusable(
        `${reason.message} Nothing was written. Import without vectors, then reindex the world.`,
      ),
    );
  }
}

/** Makes a world without text ready, or leaves it as it was. */
async function firstVectors(
  env: Env,
  ref: WorldDatabaseRef,
  hadState: boolean,
  run: () => Promise<Response>,
): Promise<Response> {
  // Before any vector is written, so that a cleanup looks for them.
  const time = await expectVectors(env, ref.worldId, ref.embeddingModel);
  let done = false;
  try {
    const response = await run();
    done = response.ok;
    if (done) await becomeReady(env, ref);
    return response;
  } finally {
    if (!done && !hadState) await undoState(env, ref, time);
  }
}

/** Never throws, so that the caller gets the reason of the failed import. */
async function undoState(env: Env, ref: WorldDatabaseRef, time: string) {
  const { worldId } = ref;
  try {
    // An import that failed late may have written its text and vectors.
    if (await hasText(factStore(env, ref).db, worldId)) return;
    await forgetExpected(env, worldId, time);
  } catch (error) {
    console.warn("state of a refused import not removed", { worldId, error });
  }
}

/** Unless another import has added text without a vector in the meantime. */
async function becomeReady(env: Env, ref: WorldDatabaseRef) {
  const { worldId, embeddingModel } = ref;
  const { db } = factStore(env, ref);
  const gap = await hasText(db, worldId, { withoutVector: true });
  if (gap) return;
  await setWorldState(env, worldId, "ready", embeddingModel);
  clearSdkCacheForWorld(worldId);
}
