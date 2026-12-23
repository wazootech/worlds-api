import { ConnectorError } from "./errors";

/** MAX_BODY is the largest request body, in bytes. */
const MAX_BODY = 1_000_000;

/** readBytes stops as soon as the body is over the limit. */
async function readBytes(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY) {
      throw new ConnectorError("TOO_LARGE", `Over ${MAX_BODY} bytes`);
    }
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/** readBody returns the body as text, once it matches the signed checksum. */
export async function readBody(
  request: Request,
  checksum: string,
): Promise<string> {
  const bytes = await readBytes(request);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0"));
  if (hex.join("") !== checksum) {
    throw new ConnectorError("CHECKSUM_MISMATCH", "The body was changed");
  }
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return decoder.decode(bytes);
  } catch {
    throw new ConnectorError("INVALID_REQUEST", "The body is not UTF-8");
  }
}

/** parseObject reads a JSON object. Its fields are checked where they are used. */
export function parseObject(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The parser's message would repeat a part of the body.
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConnectorError("INVALID_REQUEST", "The body is not an object");
  }
  return value as Record<string, unknown>;
}
