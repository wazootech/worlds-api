import { createCloudflareWorldsSdk } from "@wazootech/worlds-cloudflare";
import { namespaceWriteBudget } from "./write-budget";
import type { WorldsSdkInterface } from "@wazootech/worlds-sdk";
import type { Env } from "@/env";
import { EMBEDDING_DIMENSIONS } from "./embeddings/catalog";
import { withInferenceLimits } from "./inference";
import { noteWrite } from "./embeddings/missed-vectors";
import { resolveEmbeddingService } from "./embeddings/service";
import { KEY_CACHE_TTL_MS } from "./embeddings/store";
import { factStore } from "./fact-store";
import { engineDatabase } from "./world-db/engine-database";
import type { SdkOptions } from "./world-db/options";
import type { WorldDatabaseRef } from "./world-db/resolve";
import { rememberVectors, withWholeWrites } from "./world-db/whole-writes";

export { resolveWorldDatabase } from "./world-db/resolve";
export type { WorldDatabaseRef } from "./world-db/resolve";

/**
 * Cache SDK instances keyed by world_id plus candidateCount. The search
 * candidate pool is provider-internal but sized per request (D2:
 * max(limit, world.topK)), so worlds configured differently or queried with
 * different limits may hold several SDK instances.
 */
type CachedSdk = { sdk: WorldsSdkInterface; expires?: number };
const sdkCache = new Map<string, CachedSdk>();

/**
 * One key per database. The engine remembers under it that the database is set
 * up, since the wrapper it gets is new each time. clearSdkCache drops the keys.
 */
let databaseKeys = new WeakMap<D1Database, object>();

function databaseKeyOf(binding: D1Database): object {
  const key = databaseKeys.get(binding) ?? {};
  databaseKeys.set(binding, key);
  return key;
}

function sdkCacheKey(
  worldId: string,
  candidateCount?: number,
  forReindex?: boolean,
): string {
  const base =
    candidateCount === undefined ? worldId : `${worldId}:${candidateCount}`;
  return forReindex ? `${base}:reindex` : base;
}

/**
 * Returns a WorldsSdk backed by the database that holds the world, scoped to it
 * via the SDK's native worldId option. The SDK owns all data-plane scoping and
 * schema validation for that database.
 *
 * candidateCount sizes the search candidate pool at the SQL level
 * (provider-internal per the hosted search contract, worlds-api#30 D2). Routes
 * pass `max(limit, world.topK)`; omit it for non-search callers, which get the
 * SDK's default (limit 100).
 *
 * The SDK is cached per world_id and candidateCount — initialization (schema
 * check) only runs once per distinct combination per worker lifetime.
 */
export async function getWorldSdk(
  env: Env,
  ref: WorldDatabaseRef,
  candidateCount?: number,
  options: SdkOptions = {},
): Promise<WorldsSdkInterface> {
  // Refresh whether this namespace has a budget (cached 30s) before any work,
  // so a cached SDK's writes are counted or not as the budget stands now.
  if (!ref.database) await namespaceWriteBudget(env, ref.namespace);
  const { db, vectorize } = factStore(env, ref);
  const windowed = options.includeSubjects !== undefined;
  const oneUse = windowed || options.guard || options.plan || options.embedder;
  // Part of the key, so changing one of these settings applies to the next
  // request in every isolate, not when a cached SDK expires.
  const key =
    sdkCacheKey(ref.worldId, candidateCount, options.forReindex) +
    (ref.database ? `:in:${ref.database.id}` : "") +
    (ref.provenance ? ":provenance" : "") +
    (ref.shacl === false ? ":unchecked" : "") +
    (ref.embeds ? `:embeds:${ref.embeddingModel}` : "");
  if (!oneUse) {
    const cached = sdkCache.get(key);
    if (
      cached &&
      (cached.expires === undefined || cached.expires > Date.now())
    ) {
      return cached.sdk;
    }
    sdkCache.delete(key);
  }

  // BYOK embeddings (worlds-api#1). resolveEmbeddingService fails closed and
  // never throws: without the switch, a KEK, an active credential, an
  // allowlisted model, and a ready (non-stale) world it returns undefined and
  // the engine runs keyword-only. A world that `ref` says has no usable vectors
  // is not looked at again, so that the SDK fits its cache key. Searches with
  // candidateCount are "query" operations for the spend guard; imports and
  // reindex are "index".
  const resolved =
    options.embedder ??
    (ref.embeds || options.forReindex
      ? await resolveEmbeddingService(env, ref, {
          operation: candidateCount !== undefined ? "query" : "index",
          forReindex: options.forReindex,
          maxUnits: options.maxUnits,
        })
      : undefined);
  // Not for searches, whose texts nothing would forget.
  const memory =
    resolved && candidateCount === undefined && !options.plan
      ? rememberVectors(resolved)
      : undefined;
  const embeddingService = memory?.service ?? resolved;

  const engine = await createCloudflareWorldsSdk({
    ...engineDatabase(env, ref, options),
    databaseKey: databaseKeyOf(db),
    worldId: ref.worldId,
    // Off unless the world opted in. The data plane additionally needs the
    // quads.derived column (a commit fails without it).
    ...(ref.inference?.enabled && {
      inference: withInferenceLimits(ref.inference),
    }),
    // The API returns records only, so skip the correction chains.
    ...(ref.provenance && { provenance: { enabled: true, history: false } }),
    // On unless the world opted out; a world without shapes is unaffected.
    ...(ref.shacl === false && { shacl: { enabled: false } }),
    ...(windowed && { include: { subjects: options.includeSubjects } }),
    ...(candidateCount !== undefined && { candidateCount }),
    ...(vectorize && { vectorize }),
    // The world's one model, in the per-model vector layout (worlds-sdk-ts#411):
    // its vectors carry a model_key and a per-model id, so a model change
    // never collides with the vectors of the model before.
    ...(embeddingService && {
      embeddingModels: [
        {
          id: ref.embeddingModel,
          dimensions: EMBEDDING_DIMENSIONS,
          service: embeddingService,
        },
      ],
    }),
  });
  const sdk = options.plan
    ? engine
    : withWholeWrites(
        engine,
        (plan) =>
          getWorldSdk(env, ref, candidateCount, {
            ...options,
            plan,
            embedder: embeddingService,
          }),
        () => memory?.forget(),
        () => noteWrite(env, ref, embeddingService && ref.embeddingModel),
      );

  // An SDK reflects credential/state resolved at build time (an embedder, or
  // its absence), so its cache lifetime is bounded to keep revocation,
  // staleness, and newly-ready worlds effective across isolates (design 2.2:
  // <= 60 s).
  if (oneUse) return sdk;
  // Its embedder could not be made this time, so the next request tries again.
  if (ref.embeds && !embeddingService) return sdk;
  sdkCache.set(key, {
    sdk,
    expires: Date.now() + KEY_CACHE_TTL_MS,
  });
  return sdk;
}

/**
 * Clear the SDK cache for a specific world (e.g., after state changes),
 * including candidateCount-suffixed instances (`worldId:20` etc.).
 */
export function clearSdkCacheForWorld(worldId: string): void {
  for (const key of [...sdkCache.keys()]) {
    if (key === worldId || key.startsWith(`${worldId}:`)) {
      sdkCache.delete(key);
    }
  }
}

/** Clear the entire SDK cache (e.g., after schema changes or namespace delete). */
export function clearSdkCache(): void {
  sdkCache.clear();
  databaseKeys = new WeakMap();
}
