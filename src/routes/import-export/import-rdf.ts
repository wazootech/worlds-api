import { respondError } from "../../lib/error-response";
import type { Context } from "hono";
import { parseTurtleQuads } from "@wazootech/sparql-engine";
import { materializeImportQuads } from "@wazootech/worlds-sdk/quad-store";
import type { WriteProvenance } from "../../lib/provenance";
import { respond } from "../../lib/respond";
import { warningFields } from "../../lib/shacl-warnings";
import { RDF_IMPORT_CONTENT_TYPES } from "./constants";
import { countImported, type WorldSdk } from "./import-branches";

export async function importRdf(
  c: Context,
  client: WorldSdk,
  data: string,
  mediaType: string,
  quadsCap: number,
  provenance?: WriteProvenance,
) {
  // Counts the quads and reports syntax errors. These quads are not stored:
  // the parser numbers unnamed nodes from b1 in every document, so storing
  // them would join nodes of unrelated documents.
  let count: number;
  try {
    count = parseTurtleQuads(data).length;
  } catch (error) {
    return respondError(c, {
      code: "INVALID_ARGUMENT",
      message: `Could not parse ${mediaType}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  }
  if (count > quadsCap) {
    return respondError(c, {
      code: "PAYLOAD_TOO_LARGE",
      message: `Import exceeds the ${quadsCap} quad limit per request`,
    });
  }
  // Labels blank nodes per document. Only after the cap, so that a refused
  // import costs one parse.
  const quads = await materializeImportQuads({
    kind: "serialized",
    contentType: mediaType,
    data,
  });
  const result = await client.import({
    source: { kind: "quads", quads },
    ...(provenance && { provenance }),
  });
  countImported(c, quads.length);
  return respond(c, {
    imported: { quads: quads.length, chunks: 0 },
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
