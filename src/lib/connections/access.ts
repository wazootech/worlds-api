import type { Env } from "@/env";
import type { ConnectorAccess } from "@/lib/connector/client";
import { execute, getDb, queryOne } from "@/lib/db";
import { WorldDatabaseUnavailableError } from "@/lib/fact-store/unavailable";
import { type KeyPlace, openSigningKey, type SealedPrivateKey } from "./keys";

/** How long an isolate uses an address and key before it looks again. */
const REMEMBERED = 60_000;

const ACTIVE_KEY = `SELECT c.namespace, k.* FROM connection_keys k
  JOIN connections c ON c.connection_id = k.connection_id
  WHERE k.connection_id = ? AND k.state = 'active'`;

type ActiveKey = KeyPlace & SealedPrivateKey & { address: string };

async function findAccess(env: Env, id: string): Promise<ConnectorAccess> {
  const row = await queryOne<ActiveKey>(getDb(env), ACTIVE_KEY, [id]);
  // A disconnect erases the keys, also while a request is on its way.
  if (!row) throw new WorldDatabaseUnavailableError("disconnected");
  const opened = await openSigningKey(env, row, row);
  if (!opened) {
    console.error("A connection's key can't be opened", {
      connection: id,
      kekVersion: row.kek_version,
    });
    throw new WorldDatabaseUnavailableError("unreachable");
  }
  const { signing, resealed } = opened;
  if (resealed) {
    // Only if nobody replaced or erased the key meanwhile.
    const store = execute(
      getDb(env),
      `UPDATE connection_keys SET ciphertext = ?, iv = ?, kek_version = ?
       WHERE connection_id = ? AND key_id = ? AND ciphertext = ?`,
      [
        resealed.ciphertext,
        resealed.iv,
        resealed.kek_version,
        id,
        row.key_id,
        row.ciphertext,
      ],
    );
    // The old secret still works, and the next look-up tries again.
    await store.catch((error: unknown) =>
      console.error("A connection's key can't be sealed again", { error }),
    );
  }
  return { address: row.address, signing };
}

/**
 * connectorAccess finds a connection's address and key, and remembers them. It
 * never shares a look-up that still runs: Cloudflare can cancel the request that
 * it belongs to, and then it never ends for the others.
 */
export function connectorAccess(env: Env, id: string) {
  let found: { access: ConnectorAccess; until: number } | undefined;
  return async (fresh: boolean): Promise<ConnectorAccess> => {
    if (!fresh && found && Date.now() < found.until) return found.access;
    found = undefined;
    const access = await findAccess(env, id);
    found = { access, until: Date.now() + REMEMBERED };
    return access;
  };
}
