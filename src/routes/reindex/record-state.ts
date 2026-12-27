import type { Env } from "@/env";
import { becomeReady, factsVersion } from "@/lib/embeddings/missed-vectors";
import {
  setWorldState,
  type WorldEmbeddingStateValue,
  type WorldState,
} from "@/lib/embeddings/store";
import type { WorldDatabaseRef } from "@/lib/world-db";

/**
 * stateRecorder records the embedding state of one reindex call, which began
 * with `previous`. It records nothing over a state that another request has
 * recorded since, such as a change of model, and it never throws.
 */
export async function stateRecorder(
  env: Env,
  ref: WorldDatabaseRef,
  previous: WorldState | null,
) {
  const { worldId } = ref;
  const version = await factsVersion(env, ref);
  let since = previous?.update_time;
  const notRecorded = () => {
    console.warn("embedding state not recorded after reindex", { worldId });
    return false;
  };
  return {
    recordState: async (
      next: WorldEmbeddingStateValue,
      cursor: string | null,
    ): Promise<void> => {
      try {
        since =
          (await setWorldState(env, worldId, next, ref.embeddingModel, {
            cursor,
            since,
          })) ?? since;
      } catch {
        notRecorded();
      }
    },
    /** Text that came during the call, and has no vector, needs another one. */
    finish: async () =>
      (await becomeReady(env, ref, { since, version }).catch(notRecorded))
        ? ("completed" as const)
        : ("in_progress" as const),
  };
}
