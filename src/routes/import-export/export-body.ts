import type { Quad } from "@rdfjs/types";
import {
  quadsToJsonLdGraphs,
  serializeQuadsToJsonLd,
} from "@/lib/export-serializers";
import { serializeRdf, toJsonRow, toTextLine } from "./export-formats";
import type { ExportPage } from "./export-page";
import { type QuadRange, readQuads } from "./export-rows";
import { textStream } from "./export-stream";

type D1Database = import("@cloudflare/workers-types").D1Database;

/** Reads a page in parts: all of its quads, or those of one kind of graph. */
type ReadParts = (graphs?: QuadRange["graphs"]) => AsyncGenerator<Quad[]>;

/** wholeBody is the body of a page that one read holds. */
export function wholeBody({ format, first, nextOffset }: ExportPage): string {
  switch (format) {
    case "application/json":
      return JSON.stringify({ quads: first.map(toJsonRow), nextOffset });
    case "text/plain":
      return first.map(toTextLine).join("\n");
    case "application/ld+json":
      return serializeQuadsToJsonLd(first);
    default:
      return serializeRdf(format, first);
  }
}

/** streamedBody is the body of a longer page. */
export function streamedBody(
  db: D1Database,
  page: ExportPage,
  onExported: (quads: number) => void,
): ReadableStream<Uint8Array> {
  const texts = pageTexts(page, async function* (graphs) {
    for await (const quads of readParts(db, page, graphs)) {
      onExported(quads.length);
      yield quads;
    }
  });
  return textStream(texts);
}

/** readParts skips empty parts, so every text it leads to has content. */
async function* readParts(
  db: D1Database,
  { first, rest }: ExportPage,
  graphs?: QuadRange["graphs"],
): AsyncGenerator<Quad[]> {
  const start = graphs
    ? first.filter(
        ({ graph }) =>
          (graph.termType === "DefaultGraph") === (graphs === "default"),
      )
    : first;
  if (start.length > 0) yield start;
  let after = rest?.after;
  let more = rest !== undefined;
  while (more) {
    const read = await readQuads(db, { ...rest!, after, graphs });
    if (read.quads.length > 0) yield read.quads;
    ({ last: after, more } = read);
  }
}

async function* pageTexts(
  { format, nextOffset }: ExportPage,
  parts: ReadParts,
): AsyncGenerator<string, void, undefined> {
  if (format === "application/json") {
    yield '{"quads":[';
    yield* separated(parts(), ",", (quad) => JSON.stringify(toJsonRow(quad)));
    yield nextOffset === undefined ? "]}" : `],"nextOffset":${nextOffset}}`;
  } else if (format === "text/plain") {
    yield* separated(parts(), "\n", toTextLine);
  } else if (format === "application/ld+json") {
    yield* jsonLdTexts(parts);
  } else {
    for await (const quads of parts()) yield serializeRdf(format, quads);
  }
}

/** separated writes each quad, with a separator between any two of them. */
async function* separated(
  parts: AsyncGenerator<Quad[]>,
  separator: string,
  write: (quad: Quad) => string,
): AsyncGenerator<string, void, undefined> {
  let before = "";
  for await (const quads of parts) {
    yield before + quads.map(write).join(separator);
    before = separator;
  }
}

/**
 * jsonLdTexts reads the page twice: the default graph, then the named graphs.
 * The default graph has no "@id" that would join its parts, so it is one object.
 * A named graph, or a subject, that comes back in a later part is written again
 * under the same "@id", which JSON-LD reads as one.
 */
async function* jsonLdTexts(
  parts: ReadParts,
): AsyncGenerator<string, void, undefined> {
  const list = (items: unknown[]) =>
    items.map((item) => JSON.stringify(item)).join(",");
  yield '{"@context":{},"@graph":[';
  let before = '{"@graph":[';
  for await (const quads of parts("default")) {
    yield before +
      list(quadsToJsonLdGraphs(quads).flatMap((graph) => graph["@graph"]));
    before = ",";
  }
  const hasDefault = before === ",";
  if (hasDefault) yield "]}";
  before = hasDefault ? "," : "";
  for await (const quads of parts("named")) {
    yield before + list(quadsToJsonLdGraphs(quads));
    before = ",";
  }
  yield "]}";
}
