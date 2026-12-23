/** Env is everything the connector can reach in the user's account. */
export interface Env {
  DB: D1Database;
  /** Missing when the user gave no permission for an index. */
  VECTORS?: Vectorize;
  /** The public keys that may sign: `{ "<key ID>": "<32 bytes, base64url>" }`. */
  KEYS: string;
}
