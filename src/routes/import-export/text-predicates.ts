import type { QuadRange } from "./export-range";

/** WRITTEN_TEXT_PREDICATE is the predicate that a text import stores. */
export const WRITTEN_TEXT_PREDICATE = "http://schema.org/text";

const OTHER_TEXT_PREDICATE = "https://schema.org/text";

/**
 * textRanges selects the text of a world: first all of it under the `http`
 * address, then the text that is only under the `https` one. A text/plain
 * offset counts lines in this order. Offsets from before the `https` address
 * was read (#387) counted only the `http` lines, so they still fit.
 */
export function textRanges(world: QuadRange): QuadRange[] {
  return [
    { ...world, predicate: WRITTEN_TEXT_PREDICATE },
    {
      ...world,
      predicate: OTHER_TEXT_PREDICATE,
      unlessUnder: WRITTEN_TEXT_PREDICATE,
    },
  ];
}
