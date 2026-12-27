import type { Env } from "@/env";
import { execute, getDb, query, queryOne } from "@/lib/db";
import {
  getEmbeddingModel,
  type EmbeddingProviderId,
} from "@/lib/embeddings/catalog";
import { sha256Hex } from "@/lib/crypto";
import { AUTH_FAILURE_THRESHOLD, type CredentialRow } from "./credential-types";

/**
 * keyFingerprint names a key without revealing it: the first 8 hex digits of
 * its SHA-256. A credential keeps its ID when its key is replaced, so this is
 * what tells one key from the next.
 */
export async function keyFingerprint(apiKey: string): Promise<string> {
  return (await sha256Hex(apiKey)).slice(0, 8);
}

export async function getCredential(
  env: Env,
  namespace: string,
  provider: EmbeddingProviderId,
): Promise<CredentialRow | null> {
  return queryOne<CredentialRow>(
    getDb(env),
    "SELECT * FROM embedding_credentials WHERE namespace = ? AND provider = ?",
    [namespace, provider],
  );
}

/** Every credential row the namespace holds, newest first (revoked included). */
export async function listCredentials(
  env: Env,
  namespace: string,
): Promise<CredentialRow[]> {
  return (
    (await query<CredentialRow>(
      getDb(env),
      "SELECT * FROM embedding_credentials WHERE namespace = ? ORDER BY create_time DESC",
      [namespace],
    )) ?? []
  );
}

/**
 * The namespace's credential for the provider that serves `modelId`, or null
 * when the model is not allowlisted or the namespace has no credential for it.
 */
export async function getCredentialForModel(
  env: Env,
  namespace: string,
  modelId: string,
): Promise<CredentialRow | null> {
  const provider = getEmbeddingModel(modelId)?.provider;
  return provider ? getCredential(env, namespace, provider) : null;
}

/**
 * recordAuthFailure counts a refusal of `apiKey`, and marks the credential
 * invalid at the threshold. The statement itself checks that the credential
 * still holds that key, so a late refusal of a replaced key changes nothing.
 */
export async function recordAuthFailure(
  env: Env,
  credentialId: string,
  apiKey: string,
): Promise<void> {
  await execute(
    getDb(env),
    `UPDATE embedding_credentials
       SET consecutive_auth_failures = consecutive_auth_failures + 1,
           status = CASE WHEN consecutive_auth_failures + 1 >= ? THEN 'invalid' ELSE status END
     WHERE credential_id = ? AND fingerprint = ? AND status = 'active'`,
    [AUTH_FAILURE_THRESHOLD, credentialId, await keyFingerprint(apiKey)],
  );
}

/** recordAuthSuccess clears the count, if the credential still holds `apiKey`. */
export async function recordAuthSuccess(
  env: Env,
  credentialId: string,
  apiKey: string,
): Promise<void> {
  await execute(
    getDb(env),
    "UPDATE embedding_credentials SET consecutive_auth_failures = 0 WHERE credential_id = ? AND fingerprint = ? AND consecutive_auth_failures > 0",
    [credentialId, await keyFingerprint(apiKey)],
  );
}
