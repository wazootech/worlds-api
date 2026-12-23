import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";

export const HOST = "wazoo-test.example.workers.dev";

/** A key pair as worlds-api makes it, and its public half as in KEYS. */
export function newKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, raw: String(publicKey.export({ format: "jwk" }).x) };
}

export const sha256 = (body: string) =>
  createHash("sha256").update(body).digest("hex");

/** An ID with a time of this many milliseconds from now. */
export const newId = (offset = 0) =>
  `${Date.now() + offset}-${randomBytes(16).toString("hex")}`;

/** What to sign with, and what to sign instead of the real values. */
export interface Signing {
  key: KeyObject;
  keyId?: string;
  id?: string;
  host?: string;
  path?: string;
  method?: string;
  checksum?: string;
  /** Headers to replace after signing. */
  headers?: Record<string, string>;
}

/** Signs a request as docs/connector-protocol.md says. */
export function signedRequest(
  method: string,
  path: string,
  body: string | undefined,
  signing: Signing,
) {
  const { keyId = "k1", id = newId() } = signing;
  const checksum = signing.checksum ?? sha256(body ?? "");
  const text = [
    "wazoo-connector-v1",
    signing.method ?? method,
    signing.host ?? HOST,
    signing.path ?? path,
    keyId,
    id,
    checksum,
  ].join("\n");
  const signature = sign(null, Buffer.from(text), signing.key);
  return {
    url: `https://${HOST}${path}`,
    init: {
      method,
      body,
      headers: {
        "x-wazoo-key": keyId,
        "x-wazoo-request": id,
        "x-wazoo-body": checksum,
        "x-wazoo-signature": signature.toString("base64url"),
        ...signing.headers,
      },
    },
  };
}
