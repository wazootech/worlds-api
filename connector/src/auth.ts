import type { Env } from "./env";
import { ConnectorError } from "./errors";
import { isCurrent, REQUEST_LIFE, timeOf } from "./timed-id";

const encoder = new TextEncoder();
const importedKeys = new Map<string, Promise<CryptoKey>>();

/** SignedRequest is what the headers say, once the signature is checked. */
export interface SignedRequest {
  id: string;
  /** SHA-256 that the body must have. */
  checksum: string;
}

function base64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function publicKey(env: Env, keyId: string): Promise<CryptoKey> | undefined {
  const keys = JSON.parse(env.KEYS) as Record<string, string>;
  if (!Object.hasOwn(keys, keyId)) return undefined;
  const raw = keys[keyId];
  let key = importedKeys.get(raw);
  if (!key) {
    key = crypto.subtle.importKey("raw", base64url(raw), "Ed25519", false, [
      "verify",
    ]);
    importedKeys.set(raw, key);
  }
  return key;
}

/**
 * checkSignature reads only the address and the headers, so that a request from
 * a stranger costs the user almost nothing.
 */
export async function checkSignature(
  request: Request,
  env: Env,
): Promise<SignedRequest> {
  const refused = new ConnectorError("UNAUTHORIZED", "Not a signed request");
  const { host, pathname, search } = new URL(request.url);
  const header = (name: string) => request.headers.get(`x-wazoo-${name}`) ?? "";
  const keyId = header("key");
  const id = header("request");
  const checksum = header("body");
  const signature = header("signature");
  if (timeOf(id) === undefined || search !== "") throw refused;
  if (!/^[0-9a-f]{64}$/.test(checksum)) throw refused;
  if (!/^[\w-]{86}$/.test(signature)) throw refused;
  const key = await publicKey(env, keyId);
  if (!key) throw refused;

  const signed = [
    "wazoo-connector-v1",
    request.method,
    host,
    pathname,
    keyId,
    id,
    checksum,
  ].join("\n");
  const valid = await crypto.subtle.verify(
    "Ed25519",
    key,
    base64url(signature),
    encoder.encode(signed),
  );
  if (!valid) throw refused;

  checkTime(id);
  return { id, checksum };
}

/** checkTime refuses a request ID that is too old, or too far ahead. */
export function checkTime(id: string): void {
  const now = Date.now();
  if (!isCurrent(timeOf(id) ?? 0, REQUEST_LIFE, now)) {
    const message = "The request ID's time is too far off";
    throw new ConnectorError("REQUEST_EXPIRED", message, { now });
  }
}
