import type { Quad } from "@rdfjs/types";
import type { FactsDatabase } from "@/lib/fact-store";
import {
  countQuads,
  findRangeEnd,
  type QuadRange,
  type QuadRead,
  readQuads,
} from "./export-rows";

/** RangesStart is the start of what some ranges hold one after another. */
export interface RangesStart {
  quads: Quad[];
  /** The ID of each of the quads. */
  ids: string[];
  /** How many places of the ranges were read. */
  size: number;
  /** The ranges that are left. None when all quads were read. */
  rest: QuadRange[];
}

/**
 * readRangesStart reads up to `rows` quads after the first `offset` ones, with
 * at most one read of each range. It goes to a range only after the end of the
 * one before, and counts that one only when the offset lies behind it.
 */
export async function readRangesStart(
  db: FactsDatabase,
  ranges: QuadRange[],
  { rows, offset }: { rows: number; offset: number },
): Promise<RangesStart> {
  const start: RangesStart = { quads: [], ids: [], size: 0, rest: [] };
  let skip = offset;
  for (const [i, range] of ranges.entries()) {
    const left = rows - start.size;
    const read = await readQuads(db, range, { rows: left, offset: skip });
    start.quads.push(...read.quads);
    start.ids.push(...read.ids);
    start.size += read.size;
    const later = ranges.slice(i + 1);
    if (read.more) {
      start.rest = [{ ...range, after: read.last ?? range.after }, ...later];
      break;
    }
    if (read.size > 0) skip = 0;
    else if (skip > 0 && later.length > 0) {
      skip = Math.max(0, skip - (await countQuads(db, range)));
    }
  }
  return start;
}

/** endRangesAfter ends the ranges after `rows` quads, and says whether more follow. */
export async function endRangesAfter(
  db: FactsDatabase,
  ranges: QuadRange[],
  rows: number,
): Promise<{ ranges: QuadRange[]; more: boolean }> {
  let left = rows;
  for (const [i, range] of ranges.entries()) {
    const later = ranges.slice(i + 1);
    const end = await findRangeEnd(db, range, left);
    if (end) {
      const ended = { ...range, through: end.through };
      return {
        ranges: [...ranges.slice(0, i), ended],
        more: end.more || (await holdQuads(db, later)),
      };
    }
    if (later.length > 0) {
      left = Math.max(1, left - (await countQuads(db, range)));
    }
  }
  return { ranges, more: false };
}

async function holdQuads(db: FactsDatabase, ranges: QuadRange[]) {
  const { rest } = await readRangesStart(db, ranges, { rows: 0, offset: 0 });
  return rest.length > 0;
}

/** readRanges reads ranges one after another, in parts. A part can be empty. */
export async function* readRanges(
  db: FactsDatabase,
  ranges: QuadRange[] = [],
  graphs?: QuadRange["graphs"],
): AsyncGenerator<QuadRead> {
  for (const range of ranges) {
    let after = range.after;
    let more = true;
    while (more) {
      const read = await readQuads(db, { ...range, after, graphs });
      yield read;
      ({ last: after, more } = read);
    }
  }
}
