import { respondError } from "@/lib/error-response";
import type { Context } from "hono";
import { DataFactory } from "@wazootech/sparql-engine/data-model";
import { materializeImportQuads } from "@wazootech/worlds-sdk/quad-store";
import type { getWorldSdk } from "@/lib/world-db";
import { sha256Hex } from "@/lib/crypto";
import { respond } from "@/lib/respond";
import { warningFields } from "@/lib/shacl-warnings";
import type { WriteProvenance } from "@/lib/provenance";
import { countWorldUsage } from "@/lib/world-usage";
import { checkJsonRows, JsonRowsError, parseJsonRows } from "./json-rows";
import { quadToNQuad } from "./nquads";
import { WRITTEN_TEXT_PREDICATE } from "./text-predicates";

const { literal, namedNode, quad } = DataFactory;

export type WorldSdk = Awaited<ReturnType<typeof getWorldSdk>>;

/** Counts the statements of an accepted import. Call it once they are stored. */
export function countImported(c: Context, quadsImported: number): void {
  countWorldUsage(c, c.req.param("worldId")!, { quadsImported });
}

export async function importJsonQuads(
  c: Context,
  client: WorldSdk,
  data: string,
  quadsCap: number,
  provenance?: WriteProvenance,
) {
  let items: unknown[];
  try {
    items = parseJsonRows(data);
  } catch (error) {
    return invalidRows(c, error);
  }
  if (items.length > quadsCap) {
    return respondError(c, {
      code: "PAYLOAD_TOO_LARGE",
      message: `Import exceeds the ${quadsCap} quad limit per request`,
    });
  }
  // Through N-Quads, so that blank nodes get labels of their own document. Read
  // here and not by the store, to answer 400 to an address that isn't one.
  let quads: Awaited<ReturnType<typeof materializeImportQuads>>;
  try {
    quads = await materializeImportQuads({
      kind: "serialized",
      contentType: "application/n-quads",
      data: checkJsonRows(items).map(quadToNQuad).join(""),
    });
  } catch (error) {
    return invalidRows(c, error);
  }
  const result = await client.import({
    source: { kind: "quads", quads },
    ...(provenance && { provenance }),
  });

  countImported(c, items.length);
  return respond(c, {
    imported: { quads: items.length, chunks: 0 },
    ...(await warningFields(c, result)),
  });
}

function invalidRows(c: Context, error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  const message =
    error instanceof JsonRowsError
      ? reason
      : `Could not read the JSON rows as RDF: ${reason}`;
  return respondError(c, { code: "INVALID_ARGUMENT", message });
}

export async function importTextChunks(
  c: Context,
  client: WorldSdk,
  data: string,
  quadsCap: number,
  provenance?: WriteProvenance,
) {
  const lines = data
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length > quadsCap) {
    return respondError(c, {
      code: "PAYLOAD_TOO_LARGE",
      message: `Import exceeds the ${quadsCap} chunk limit per request`,
    });
  }

  // Named after the document's text and the line's place, as the SDK labels
  // blank nodes: the same text again adds nothing, and two texts share no item.
  const document = (await sha256Hex(data)).slice(0, 32);
  // Passed on as quads, not as N-Quads: a line is text even when it looks like
  // an address, and nothing has to be escaped and read back.
  const quads = lines.map((text, index) =>
    quad(
      namedNode(`urn:wazoo:chunk:${document}:${index}`),
      namedNode(WRITTEN_TEXT_PREDICATE),
      literal(text),
      namedNode(`urn:wazoo:import:${document}:${index}`),
    ),
  );

  const result = await client.import({
    source: { kind: "quads", quads },
    ...(provenance && { provenance }),
  });

  countImported(c, quads.length);
  return respond(c, {
    imported: { quads: 0, chunks: quads.length },
    ...(await warningFields(c, result)),
  });
}
