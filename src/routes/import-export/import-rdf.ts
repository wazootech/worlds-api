import { respondError } from "@/lib/error-response";
import type { Quad } from "@rdfjs/types";
import type { Context } from "hono";
import { parseTurtleQuads, QuadLimitError } from "@wazootech/sparql-engine";
import { materializeImportQuads } from "@wazootech/worlds-sdk/quad-store";
import type { ImportStamp } from "@/lib/provenance";
import { respond } from "@/lib/respond";
import { warningFields } from "@/lib/shacl-warnings";
import { RDF_IMPORT_CONTENT_TYPES } from "./constants";
import { labelDocumentPart, UnlabelledNodeError } from "./document-nodes";
import { countImported, type WorldSdk } from "./import-branches";

/** ImportRdfOptions is what a request says about the data it imports. */
export interface ImportRdfOptions extends ImportStamp {
  /** The document that `data` is a part of. Without it, `data` is all of one. */
  document?: string;
}

export async function importRdf(
  c: Context,
  client: WorldSdk,
  data: string,
  mediaType: string,
  quadsCap: number,
  { provenance, sourceIgnored, document }: ImportRdfOptions,
) {
  // Counts the quads and reports syntax errors. These quads are not stored as
  // they are: the parser numbers unnamed nodes from b1 in every document, so
  // that would join nodes of unrelated documents.
  let parsed: ReturnType<typeof parseTurtleQuads>;
  try {
    parsed = parseTurtleQuads(data, "", { maxQuads: quadsCap });
  } catch (error) {
    if (error instanceof QuadLimitError) {
      return respondError(c, {
        code: "PAYLOAD_TOO_LARGE",
        message: `Import exceeds the ${quadsCap} quad limit per request`,
      });
    }
    return respondError(c, {
      code: "INVALID_ARGUMENT",
      message: `Could not parse ${mediaType}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  }
  // Labels blank nodes per document. Only after the cap, so that a refused
  // import costs one parse at most.
  let quads: Quad[];
  try {
    quads = document
      ? labelDocumentPart(parsed, data, document)
      : await materializeImportQuads({
          kind: "serialized",
          contentType: mediaType,
          data,
        });
  } catch (error) {
    if (!(error instanceof UnlabelledNodeError)) throw error;
    return respondError(c, {
      code: "INVALID_ARGUMENT",
      message: error.message,
    });
  }
  const result = await client.import({
    source: { kind: "quads", quads },
    ...(provenance && { provenance }),
  });
  countImported(c, quads.length);
  return respond(c, {
    imported: { quads: quads.length, chunks: 0 },
    ...(sourceIgnored && { sourceIgnored }),
    ...(await warningFields(c, result)),
  });
}

export function unsupportedContentType(c: Context, contentType: string) {
  return respondError(c, {
    code: "UNSUPPORTED_CONTENT_TYPE",
    message: `Content type '${contentType}' is not supported. Use ${[
      ...RDF_IMPORT_CONTENT_TYPES,
      "application/json",
      "text/plain",
    ].join(", ")}.`,
  });
}
