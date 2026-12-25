import type { QuadRange } from "./export-range";

/** HTTPS_TEXT is the predicate that a text import stores. */
export const HTTPS_TEXT = "https://schema.org/text";

/** HTTP_TEXT is the one that it stored before #387. Those facts stay. */
export const HTTP_TEXT = "http://schema.org/text";

/**
 * textRanges selects the text of a world: first all of it under the `http`
 * address, then the text that is only under the `https` one. A text/plain
 * offset counts lines in this order. Offsets from before the `https` address
 * was read (#387) counted only the `http` lines, so they still fit.
 */
export function textRanges(world: QuadRange): QuadRange[] {
  return [
    { ...world, predicate: HTTP_TEXT },
    {
      ...world,
      predicate: HTTPS_TEXT,
      unlessUnder: HTTP_TEXT,
    },
  ];
}
