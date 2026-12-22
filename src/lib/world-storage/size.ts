/**
 * How the bytes of a stored row are estimated. A write is charged by what it
 * binds and a measurement by what is stored, with these same numbers, so the
 * two agree. Compared with the engine's tables in a SQLite file, with texts of 25
 * bytes to 20 KB, the estimate is 1 to 1.6 times what the file grew.
 */

/** A quad's text is in its row and, for the most part, in 7 index entries. */
export const QUAD_COPIES = 8;
/** SQLite gives each index entry of a longer quad a 4 KiB page of its own. */
export const LONG_QUAD_BYTES = 1200;
/** What those pages add for a long quad: 7 indexes of 4 KiB. */
export const LONG_QUAD_PAGES = 7 * 4096;
/** A chunk's text is in its row and in the full-text index. */
export const CHUNK_COPIES = 2;
/** A provenance record without its writer, source and commit, indexes included. */
export const RECORD_BYTES = 400;

const INSERT_INTO = /^\s*INSERT\b[^(]*?\bINTO\s+(quads|chunks|provenance)\b/i;

function byteSize(value: unknown): number {
  if (typeof value === "string") return Buffer.byteLength(value);
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return value.byteLength;
  }
  return 0;
}

/**
 * insertedBytes is what a statement can add to a world. `limited` is false for
 * one that a full world still accepts: deletes, and the records of deletes.
 */
export function insertedBytes(
  sql: string,
  args: readonly unknown[],
): { bytes: number; limited: boolean } {
  const table = INSERT_INTO.exec(sql)?.[1]?.toLowerCase();
  if (!table) return { bytes: 0, limited: false };
  const sizes = args.map(byteSize);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (table === "quads") {
    const pages = total > LONG_QUAD_BYTES ? LONG_QUAD_PAGES : 0;
    return { bytes: QUAD_COPIES * total + pages, limited: true };
  }
  if (table === "chunks") return { bytes: CHUNK_COPIES * total, limited: true };
  // One statement writes many records: its longest value lists their quads, by
  // hashes of 64 characters, and the other values are repeated in each record.
  const list = Math.max(0, ...sizes);
  const records = Math.max(1, Math.ceil(list / 64));
  return { bytes: records * (RECORD_BYTES + total - list), limited: false };
}
