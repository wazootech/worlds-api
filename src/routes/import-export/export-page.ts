import type { Quad } from "@rdfjs/types";
import type { ExportFormat } from "./constants";
import {
  findNamedGraphQuad,
  findRangeEnd,
  type QuadRange,
  readQuads,
} from "./export-rows";

type D1Database = import("@cloudflare/workers-types").D1Database;

const TEXT_PREDICATE = "http://schema.org/text";

export interface ExportPage {
  format: ExportFormat;
  /** The first quads of the page. All of them, unless `rest` is set. */
  first: Quad[];
  /** The ID of each of the first quads. */
  firstIds: string[];
  /** The quads that follow, when one read does not hold the page. */
  rest?: QuadRange;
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
  db: D1Database,
  request: ExportPageRequest,
): Promise<ExportPage> {
  const { worldId, format, offset, limit, statedOnly } = request;
  const range: QuadRange = {
    worldId,
    statedOnly,
    ...(format === "text/plain" && { predicate: TEXT_PREDICATE }),
  };
  const start = await readQuads(db, range, { rows: limit, offset });
  const page = { format, first: start.quads, firstIds: start.ids };
  if (!start.more) return page;
  if (start.size === limit) return { ...page, nextOffset: offset + limit };

  const rest: QuadRange = { ...range, after: start.last };
  if (limit < Number.MAX_SAFE_INTEGER) {
    const end = await findRangeEnd(db, rest, limit - start.size);
    rest.through = end?.through;
    if (end?.more) Object.assign(page, { nextOffset: offset + limit });
  }
  return { ...page, rest };
}

/**
 * namedGraphIn returns the name of a named graph that the page has a quad in,
 * if any. N-Triples can't hold one, which must be known before the body starts.
 */
export async function namedGraphIn(
  db: D1Database,
  { first, rest }: ExportPage,
): Promise<string | undefined> {
  const named =
    first.find(({ graph }) => graph.termType !== "DefaultGraph") ??
    (rest && (await findNamedGraphQuad(db, rest)));
  return named?.graph.value;
}
