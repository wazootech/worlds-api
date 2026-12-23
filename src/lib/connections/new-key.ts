import type { Env } from "@/env";
import { hex } from "@/lib/connector/signing";
import { execute, getDb, now, query } from "@/lib/db";
import type { KekRef } from "@/lib/embeddings/envelope";
import { createKeyPair, type KeyPlace, type SealedPrivateKey } from "./keys";

/** CurrentKey is a key that isn't replaced, with its private half sealed. */
export type CurrentKey = KeyPlace &
  SealedPrivateKey & {
    state: "new" | "active";
    worker_name: string;
    public_key: string;
  };

/** random makes the part of a name that nobody can guess. */
export const random = (bytes: number) =>
  hex(crypto.getRandomValues(new Uint8Array(bytes)));

/** newStorageId names a storage that worlds are created in. */
export const newStorageId = () => `sto_${random(16)}`;

/** NOT_DELETED is true while the namespace ?1 exists. */
export const NOT_DELETED =
  "NOT EXISTS (SELECT 1 FROM deleted_namespaces WHERE namespace = ?1)";

/** currentKeys returns the new key first, and then the active one. */
export function currentKeys(env: Env, id: string): Promise<CurrentKey[]> {
  return query<CurrentKey>(
    getDb(env),
    `SELECT c.namespace, k.* FROM connection_keys k
     JOIN connections c ON c.connection_id = k.connection_id
     WHERE k.connection_id = ? AND k.state IN ('new', 'active') ORDER BY k.state DESC`,
    [id],
  );
}

/**
 * retireKey gives up a new key that can't be opened, since only one can be new.
 * Its Worker may exist already, so it is listed among the old ones.
 */
export async function retireKey(env: Env, key: CurrentKey): Promise<void> {
  await execute(
    getDb(env),
    `UPDATE connection_keys SET state = 'old', ciphertext = NULL, iv = NULL
     WHERE connection_id = ? AND key_id = ? AND state = 'new'`,
    [key.connection_id, key.key_id],
  );
}

/** addKey is the statement that adds a new key, if the connection is ready for one. */
export async function addKey(
  env: Env,
  kek: KekRef,
  namespace: string,
  id: string,
) {
  const [last] = await query<{ n: number }>(
    getDb(env),
    "SELECT COUNT(*) AS n FROM connection_keys WHERE connection_id = ?",
    [id],
  );
  // Counted and random: a key's name is never used again, also not after its row
  // was deleted.
  const keyId = `k${Number(last?.n) + 1}-${random(4)}`;
  const place = { namespace, connection_id: id, key_id: keyId };
  const key = await createKeyPair(kek, place);
  return getDb(env)
    .prepare(
      `INSERT OR IGNORE INTO connection_keys
         (connection_id, key_id, state, worker_name, public_key, ciphertext, iv, kek_version, create_time)
       SELECT ?2, ?3, 'new', ?4, ?5, ?6, ?7, ?8, ?9 WHERE ${NOT_DELETED}
         AND EXISTS (SELECT 1 FROM connected_databases WHERE database_id = ?2 AND state != 'disconnected')`,
    )
    .bind(
      namespace,
      id,
      keyId,
      `wazoo-${random(8)}`,
      key.public_key,
      key.ciphertext,
      key.iv,
      key.kek_version,
      now(),
    );
}
