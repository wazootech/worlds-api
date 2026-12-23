import { sha256Hex } from "@/lib/crypto";

/** SigningKey is our half of a connection's key pair, ready to sign. */
export interface SigningKey {
  /** Its name in the connector's variable KEYS. */
  id: string;
  key: CryptoKey;
}

/** hex encodes bytes in lowercase. */
export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

/** base64url encodes bytes without padding. */
export function base64url(bytes: ArrayBuffer | Uint8Array): string {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/** timedId makes the ID of a request or a transfer, which starts with its time. */
export function timedId(): string {
  return `${Date.now()}-${hex(crypto.getRandomValues(new Uint8Array(16)))}`;
}

/** Signs a request as docs/connector-protocol.md says, and returns its headers. */
export async function signedHeaders(
  signing: SigningKey,
  request: { method: string; url: URL; id: string; body: string },
): Promise<Record<string, string>> {
  const { method, url, id, body } = request;
  const checksum = await sha256Hex(body);
  const text = [
    "wazoo-connector-v1",
    method,
    url.host,
    url.pathname,
    signing.id,
    id,
    checksum,
  ].join("\n");
  const signature = await crypto.subtle.sign(
    "Ed25519",
    signing.key,
    new TextEncoder().encode(text),
  );
  return {
    "User-Agent": "Wazoo-Worlds-API",
    "X-Wazoo-Key": signing.id,
    "X-Wazoo-Request": id,
    "X-Wazoo-Body": checksum,
    "X-Wazoo-Signature": base64url(signature),
  };
}
