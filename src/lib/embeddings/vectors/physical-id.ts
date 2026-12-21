import { modelKey } from "@wazootech/worlds-sdk";
import { EMBEDDING_MODEL_IDS } from "@/lib/embeddings/catalog";

/**
 * Physical Vectorize id of a chunk vector.
 *
 * `@wazootech/worlds-cloudflare` does not export its VectorizeVectorSearchIndex from any
 * public entry point, so this mirrors its private `physicalId`: vectors are
 * namespaced per world (two worlds holding the same text must not share or
 * delete each other's vectors) and, since Vectorize caps ids at 64 bytes,
 * hashed as `v.` + base64url(SHA-256(`${worldId}\u0000${resultId}`)).
 * tests/byok-vector-cleanup.test.ts pins this against the installed package,
 * so an upstream change fails CI instead of silently orphaning vectors.
 */
export async function physicalVectorId(
  worldId: string,
  resultId: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${worldId}\u0000${resultId}`),
  );
  let binary = "";
  for (const byte of new Uint8Array(digest))
    binary += String.fromCharCode(byte);
  const base64Url = btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `v.${base64Url}`;
}

/**
 * Physical Vectorize id of a chunk vector for one embedding model. Since
 * `@wazootech/worlds-cloudflare` 0.16.8, a world built with `embeddingModels`
 * suffixes the per-world id with `.` and the model's key, so several models
 * can share the index (worlds-sdk-ts#411).
 */
export async function modelVectorId(
  worldId: string,
  resultId: string,
  modelId: string,
): Promise<string> {
  return `${await physicalVectorId(worldId, resultId)}.${modelKey(modelId)}`;
}

/**
 * Every id a chunk vector of this world can have: the id from before
 * per-model ids, and one per allowlisted model. Deleting all of them also
 * removes vectors a world wrote under a model it no longer uses.
 */
export async function worldVectorIds(
  worldId: string,
  resultId: string,
): Promise<string[]> {
  const legacy = await physicalVectorId(worldId, resultId);
  return [
    legacy,
    ...EMBEDDING_MODEL_IDS.map((modelId) => `${legacy}.${modelKey(modelId)}`),
  ];
}
