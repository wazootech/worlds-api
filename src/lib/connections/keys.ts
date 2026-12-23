import type { Env } from "@/env";
import { base64url, type SigningKey } from "@/lib/connector/signing";
import {
  currentKek,
  type KekRef,
  kekForVersion,
  openKey,
  sealKey,
} from "@/lib/embeddings/envelope";

/** KeyPlace is what a private key is bound to. Elsewhere it can't be opened. */
export type KeyPlace = {
  namespace: string;
  connection_id: string;
  key_id: string;
};

/** SealedPrivateKey is how `connection_keys` stores a private key. */
export type SealedPrivateKey = {
  ciphertext: string;
  iv: string;
  kek_version: number;
};

const additionalData = (place: KeyPlace) =>
  new TextEncoder().encode(
    JSON.stringify([
      "wazoo connection key",
      place.namespace,
      place.connection_id,
      place.key_id,
    ]),
  );

/** connectionKek is the newest key that seals private keys, if there is one. */
export const connectionKek = (env: Env) => currentKek(env, "connection");

/** createKeyPair makes the keys of a connection. The private one leaves sealed. */
export async function createKeyPair(
  kek: KekRef,
  place: KeyPlace,
): Promise<SealedPrivateKey & { public_key: string }> {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const [privateKey, publicKey] = (await Promise.all([
    crypto.subtle.exportKey("pkcs8", pair.privateKey),
    crypto.subtle.exportKey("raw", pair.publicKey),
  ])) as ArrayBuffer[];
  const text = base64url(privateKey);
  return {
    ...(await sealKey(kek, text, additionalData(place))),
    kek_version: kek.version,
    public_key: base64url(publicKey),
  };
}

/**
 * openSigningKey opens a stored private key, or returns null if it can't. When
 * there is a newer secret, `resealed` is the key sealed with that one, to be
 * stored instead.
 */
export async function openSigningKey(
  env: Env,
  place: KeyPlace,
  sealed: SealedPrivateKey,
): Promise<{ signing: SigningKey; resealed?: SealedPrivateKey } | null> {
  const bound = additionalData(place);
  const kek = await kekForVersion(env, sealed.kek_version, "connection");
  const text = kek && (await openKey(kek, sealed, bound));
  if (!text) return null;
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", bytes, "Ed25519", false, [
    "sign",
  ]);
  const signing = { id: place.key_id, key };
  const newest = await connectionKek(env);
  if (!newest || newest.version === sealed.kek_version) return { signing };
  const resealed = await sealKey(newest, text, bound);
  return { signing, resealed: { ...resealed, kek_version: newest.version } };
}
