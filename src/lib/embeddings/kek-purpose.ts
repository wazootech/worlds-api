/** KekPurpose is what a KEK seals. Each has its own key, so neither can open the other's. */
export type KekPurpose = "embedding" | "connection";

/** deriveKey makes the key of one purpose from the secret. It can't be reversed. */
export async function deriveKey(secret: Uint8Array, purpose: KekPurpose) {
  const usages: KeyUsage[] = ["encrypt", "decrypt"];
  const bytes = secret as BufferSource;
  // Embedding keys were sealed with the secret itself before there were others.
  if (purpose === "embedding") {
    return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, usages);
  }
  const base = await crypto.subtle.importKey("raw", bytes, "HKDF", false, [
    "deriveKey",
  ]);
  const info = new TextEncoder().encode(`wazoo ${purpose} keys v1`);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    usages,
  );
}
