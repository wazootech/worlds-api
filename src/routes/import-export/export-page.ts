import type { Quad } from "@rdfjs/types";
import type { FactsDatabase } from "@/lib/fact-store";
import type { ExportFormat } from "./constants";
import { endRangesAfter, readRangesStart } from "./export-ranges";
import { findNamedGraphQuad, type QuadRange } from "./export-rows";
import { textRanges } from "./text-predicates";

export interface ExportPage {
  format: ExportFormat;
  /** The first quads of the page. All of them, unless `rest` is set. */
  first: Quad[];
  /** The ID of each of the first quads. */
  firstIds: string[];
  /** The quads that follow, one range after another, when a page is longer. */
  rest?: QuadRange[];
  /** Where the next page starts, when quads remain after this one. */
  nextOffset?: number;
}

/** ExportPageRequest says which page of a world's export to read. */
export interface ExportPageRequest {
  /** The world to export. */
  worldId: string;
  /** The format the page is written in. `text/plain` holds only text facts. */
  format: ExportFormat;
  /** How many quads, in the export's order, come before the page. */
  offset: number;
  /**
   * The most quads the page holds. `Number.MAX_SAFE_INTEGER` means the whole
   * world from `offset` on, as for a serialized format asked for without a limit.
   */
  limit: number;
  /** Leave out the facts that the world inferred. */
  statedOnly?: boolean;
}

/**
 * readExportPage reads the start of a page and finds where the page ends. A page
 * always holds `limit` quads when the world has them, however long they are:
 * clients that ask for the whole world with a large limit do not look for a next
 * page.
 */
export async function readExportPage(
  db: FactsDatabase,
  request: ExportPageRequest,
): Promise<ExportPage> {
  const { worldId, format, offset, limit, statedOnly } = request;
  const world: QuadRange = { worldId, statedOnly };
  const ranges = format === "text/plain" ? textRanges(world) : [world];
  const start = await readRangesStart(db, ranges, { rows: limit, offset });
  const page = { format, first: start.quads, firstIds: start.ids };
  if (start.rest.length === 0) return page;
  if (start.size === limit) return { ...page, nextOffset: offset + limit };

  if (limit === Number.MAX_SAFE_INTEGER) return { ...page, rest: start.rest };
  const end = await endRangesAfter(db, start.rest, limit - start.size);
  return {
    ...page,
    rest: end.ranges,
    ...(end.more && { nextOffset: offset + limit }),
  };
}

/**
 * namedGraphIn returns the name of a named graph that the page has a quad in,
 * if any. N-Triples can't hold one, which must be known before the body starts.
 */
export async function namedGraphIn(
  db: FactsDatabase,
  { first, rest }: ExportPage,
): Promise<string | undefined> {
  let named: Quad | undefined = first.find(
    ({ graph }) => graph.termType !== "DefaultGraph",
  );
  for (const range of rest ?? []) named ??= await findNamedGraphQuad(db, range);
  return named?.graph.value;
}
