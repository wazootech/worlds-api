import type { Env } from "@/env";
import type { SigningKey } from "@/lib/connector/signing";
import { execute, getDb } from "@/lib/db";
import { type KeyPlace, openSigningKey, type SealedPrivateKey } from "./keys";

/**
 * openStoredKey opens a key of `connection_keys`, or returns null if it can't.
 * One that is sealed with an older secret is stored with the newest, so that the
 * older one can be removed some day.
 */
export async function openStoredKey(
  env: Env,
  key: KeyPlace & SealedPrivateKey,
): Promise<SigningKey | null> {
  const opened = await openSigningKey(env, key, key);
  if (!opened) {
    console.error("A connection's key can't be opened", {
      connection: key.connection_id,
      kekVersion: key.kek_version,
    });
    return null;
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
        key.connection_id,
        key.key_id,
        key.ciphertext,
      ],
    );
    // The old secret still works, and the next look-up tries again.
    await store.catch((error: unknown) =>
      console.error("A connection's key can't be sealed again", { error }),
    );
  }
  return signing;
}
