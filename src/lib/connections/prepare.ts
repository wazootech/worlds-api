import type { Env } from "@/env";
import { getDb, now, query } from "@/lib/db";
import type { KekRef } from "@/lib/embeddings/envelope";
import { ConnectionError } from "./errors";
import { connectionKek } from "./keys";
import {
  addKey,
  type CurrentKey,
  currentKeys,
  NOT_DELETED,
  newStorageId,
  random,
  retireKey,
} from "./new-key";
import { openStoredKey } from "./open-key";
import { type ConnectionRow, findConnection, listConnections } from "./view";

/** Whether namespace ?1 may start using connection ?2: no other is in its way. */
const MAY_CONNECT = `${NOT_DELETED}
  AND NOT EXISTS (SELECT 1 FROM connected_databases
    WHERE namespace = ?1 AND database_id != ?2 AND state != 'disconnected')
  AND NOT EXISTS (SELECT 1 FROM worlds
    WHERE namespace = ?1 AND database_id != ?2 AND state != 'deleted')`;

/** Says why MAY_CONNECT was false. */
async function refusal(env: Env, namespace: string, id: string) {
  const [found] = await query<{ deleted: number; open: number }>(
    getDb(env),
    `SELECT EXISTS (SELECT 1 FROM deleted_namespaces WHERE namespace = ?1) AS deleted,
       EXISTS (SELECT 1 FROM connected_databases
         WHERE namespace = ?1 AND database_id != ?2 AND state != 'disconnected') AS open`,
    [namespace, id],
  );
  if (found.deleted) return new ConnectionError("NAMESPACE_DELETED");
  return new ConnectionError(
    found.open ? "CONNECTION_EXISTS" : "WORLDS_IN_OTHER_ACCOUNT",
  );
}

/** Creates the connection of an account, or opens a disconnected one again. */
async function openConnection(
  env: Env,
  kek: KekRef,
  namespace: string,
  account: string,
  known?: ConnectionRow,
): Promise<string> {
  const db = getDb(env);
  const id = known?.connection_id ?? `con_${random(16)}`;
  const time = now();
  // One transaction, and its first statement decides for the others.
  await db.batch([
    db
      .prepare(
        `INSERT INTO connected_databases (database_id, namespace, state, create_time, update_time)
         SELECT ?2, ?1, 'pending', ?3, ?3 WHERE ${MAY_CONNECT}
         ON CONFLICT (database_id) DO UPDATE SET state = 'pending', update_time = ?3
           WHERE state = 'disconnected'`,
      )
      .bind(namespace, id, time),
    db
      .prepare(
        `INSERT INTO connections (connection_id, namespace, cloudflare_account_id, name, storage_id)
         SELECT ?2, ?1, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM connected_databases WHERE database_id = ?2)
         ON CONFLICT (connection_id) DO NOTHING`,
      )
      .bind(namespace, id, account, `wazoo-${random(8)}`, newStorageId()),
    await addKey(env, kek, namespace, id),
  ]);
  const row = (await listConnections(env, namespace)).find(
    ({ cloudflare_account_id }) => cloudflare_account_id === account,
  );
  if (!row || row.state === "disconnected") {
    throw await refusal(env, namespace, id);
  }
  return row.connection_id;
}

/**
 * prepareConnection returns the connection of a Cloudflare account, with the key
 * and the name for its Worker. Asking again returns the same ones, unless their
 * key can't be opened any more.
 */
export async function prepareConnection(
  env: Env,
  namespace: string,
  account: string,
  replaceKey: boolean,
): Promise<{ row: ConnectionRow; key: CurrentKey }> {
  const kek = await connectionKek(env);
  if (!kek) throw new ConnectionError("CONNECTIONS_NOT_CONFIGURED");
  const known = (await listConnections(env, namespace)).find(
    ({ cloudflare_account_id }) => cloudflare_account_id === account,
  );
  const id =
    known && known.state !== "disconnected"
      ? known.connection_id
      : await openConnection(env, kek, namespace, account, known);
  let [key] = await currentKeys(env, id);
  // Nobody can use a key after its secret is gone.
  const usable = key && (await openStoredKey(env, key)) !== null;
  if (!usable || (replaceKey && key.state === "active")) {
    if (key?.state === "new") await retireKey(env, key);
    await (await addKey(env, kek, namespace, id)).run();
    [key] = await currentKeys(env, id);
  }
  // The account was deleted meanwhile, or disconnected.
  if (!key) throw await refusal(env, namespace, id);
  return { row: await findConnection(env, namespace, id), key };
}
