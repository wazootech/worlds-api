export const KEY_CACHE_TTL_MS = 60_000;

type CachedKey = { key: string; credentialId: string; expires: number };
export const keyCache = new Map<string, CachedKey>();

/** A namespace holds one credential per provider; this is the lookup key for both. */
export const credentialSlot = (namespace: string, provider: string) =>
  `${namespace}|${provider}`;

/** Drops one namespace's cached keys (every provider), or all of them. */
export function invalidateKeyCache(namespace?: string): void {
  if (namespace === undefined) {
    keyCache.clear();
    return;
  }
  for (const key of keyCache.keys()) {
    if (key.startsWith(`${namespace}|`)) keyCache.delete(key);
  }
}

/**
 * forgetRefusedKey drops the cached key if it is the one the provider refused.
 * A newer key that another request has cached since then stays.
 */
export function forgetRefusedKey(
  namespace: string,
  provider: string,
  apiKey: string,
): void {
  const slot = credentialSlot(namespace, provider);
  if (keyCache.get(slot)?.key === apiKey) keyCache.delete(slot);
}
