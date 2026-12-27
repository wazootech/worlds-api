import { respondError } from "@/lib/error-response";
import type { Context } from "hono";
import { materializeImportQuads } from "@wazootech/worlds-sdk/quad-store";
import type { getWorldSdk } from "@/lib/world-db";
import { respond } from "@/lib/respond";
import { warningFields } from "@/lib/shacl-warnings";
import type { ImportStamp } from "@/lib/provenance";
import { countWorldUsage } from "@/lib/world-usage";
import { checkJsonRows, JsonRowsError, parseJsonRows } from "./json-rows";
import { quadToNQuad } from "./nquads";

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
  { provenance, sourceIgnored }: ImportStamp,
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
    ...(sourceIgnored && { sourceIgnored }),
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
