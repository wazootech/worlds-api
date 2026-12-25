/**
 * How the bytes of a stored row are estimated. A write is charged by what it
 * binds and a measurement by what is stored, with these same numbers, so the
 * two agree. Compared with the engine's tables in a SQLite file, the estimate is
 * 1 to 1.6 times what the file grew, but too low for a quad with 600 to 1,200
 * bytes of text: 0.7 times when the object is long, 0.3 when the subject is.
 */

/**
 * A quad's text is in its row and, for the most part, in 7 index entries. The 4
 * indexes by world hold one or two terms each, and the IDs: about two more copies.
 */
export const QUAD_COPIES = 10;
/** SQLite gives each index entry of a longer quad a 4 KiB page of its own. */
export const LONG_QUAD_BYTES = 1200;
/** What those pages add for a long quad: 7 indexes of 4 KiB, and the world's index of its long term. */
export const LONG_QUAD_PAGES = 8 * 4096;
/** A chunk's text is in its row and in the full-text index; a vector is not. */
export const CHUNK_COPIES = 2;
/** A provenance record with its indexes, without its writer, source and commit. */
export const RECORD_BYTES = 400;

const INSERT_INTO =
  /\bINSERT\s+(OR\s+IGNORE\s+)?[^(]*?\bINTO\s+(quads|chunks|provenance)\b/i;
/** The engine's record of a removed fact, which stops counting with the fact. */
const REMOVE_RECORD = /'remove', MAX\(/;
/** What a statement of write records binds last: time, writer, source, commit and world twice. */
const RECORD_ARGS = 6;

/** What a statement or a write adds, and whether a full world refuses it. */
export type Added = {
  bytes: number;
  limited: boolean;
  /** The IDs of the facts it writes. */
  quads?: string[];
};

function byteSize(value: unknown): number {
  if (typeof value === "string") return Buffer.byteLength(value);
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return value.byteLength;
  }
  return Array.isArray(value) ? value.length : 0;
}

const sum = (sizes: number[]) => sizes.reduce((total, size) => total + size, 0);

/** The added facts are bound as JSON lists of [id, subject, predicate, graph]. */
function recordBytes(args: readonly unknown[]): number {
  const records = args
    .slice(0, -RECORD_ARGS)
    .filter((arg) => typeof arg === "string" && arg.startsWith("[["))
    .map((list) => (JSON.parse(list as string) as unknown[]).length);
  const stamp = sum(args.slice(-RECORD_ARGS + 1, -2).map(byteSize));
  return sum(records) * (RECORD_BYTES + stamp);
}

/**
 * addedBytes is what a statement can add to a world. A full world still takes
 * the ones that a delete can need: records, and facts that stay true by
 * inference, which the engine inserts with OR IGNORE.
 */
export function addedBytes(sql: string, args: readonly unknown[]): Added {
  const [, inferred, name] = INSERT_INTO.exec(sql) ?? [];
  if (name?.toLowerCase() === "quads") {
    const text = sum(args.map(byteSize));
    const pages = text > LONG_QUAD_BYTES ? LONG_QUAD_PAGES : 0;
    const quads = [String(args[0])];
    return { bytes: QUAD_COPIES * text + pages, limited: !inferred, quads };
  }
  if (name?.toLowerCase() === "chunks") {
    const text = sum(args.filter((a) => typeof a === "string").map(byteSize));
    const all = sum(args.map(byteSize));
    return { bytes: CHUNK_COPIES * text + all - text, limited: true };
  }
  if (name && !REMOVE_RECORD.test(sql)) {
    return { bytes: recordBytes(args), limited: false };
  }
  return { bytes: 0, limited: false };
}

/**
 * addUp returns what a list of statements adds together. The engine inserts a
 * fact twice when inference yields it too, and only one of them is kept.
 */
export function addUp(
  statements: { sql: string; args: readonly unknown[] }[],
): Required<Added> {
  const seen = new Set<string>();
  let bytes = 0;
  let limited = false;
  for (const { sql, args } of statements) {
    const added = addedBytes(sql, args);
    limited ||= added.limited;
    const quad = added.quads?.[0];
    if (quad && seen.has(quad)) continue;
    if (quad) seen.add(quad);
    bytes += added.bytes;
  }
  return { bytes, limited, quads: [...seen] };
}
