import type { Env } from "@/env";
import { hex } from "@/lib/connector/signing";
import { getDb, now, query } from "@/lib/db";
import type { KekRef } from "@/lib/embeddings/envelope";
import { createKeyPair } from "./keys";

/** CurrentKey is the public side of a key that isn't replaced. */
export type CurrentKey = {
  key_id: string;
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
    `SELECT key_id, state, worker_name, public_key FROM connection_keys
     WHERE connection_id = ? AND state IN ('new', 'active') ORDER BY state DESC`,
    [id],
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
