import type { Quad } from "@rdfjs/types";
import { DataFactory } from "@wazootech/sparql-engine/data-model";
import { hashQuad } from "@wazootech/worlds-sdk/quad-store";
import { query } from "@/lib/db";
import { isMissingTable } from "@/lib/embeddings/vectors/constants";
import type { FactsDatabase } from "@/lib/fact-store";
import type { WorldDatabaseRef } from "@/lib/world-db";
import { HTTP_TEXT } from "./text-predicates";

const { namedNode, quad } = DataFactory;

/** The most IDs one read looks up. */
const LOOKUP_IDS = 5000;

/**
 * withoutHttpText leaves out each text that the world states under the `http`
 * address, in the same graph. Imports wrote that address before #387, so
 * without this, the same text again would be stored a second time.
 *
 * An ID is a hash of its fact, so the `http` one is known without a search.
 */
export async function withoutHttpText(
  db: FactsDatabase,
  { worldId, inference }: Pick<WorldDatabaseRef, "worldId" | "inference">,
  quads: Quad[],
): Promise<Quad[]> {
  const ids = quads.map(({ subject, object, graph }) =>
    hashQuad(quad(subject, namedNode(HTTP_TEXT), object, graph)),
  );
  // As the engine does: only inference needs the column, and a text that is
  // only inferred is still written.
  const stated = inference?.enabled ? " AND derived = 0" : "";
  const known = new Set<string>();
  for (let start = 0; start < ids.length; start += LOOKUP_IDS) {
    const some = ids.slice(start, start + LOOKUP_IDS);
    const rows = await query<{ id: string }>(
      db,
      `SELECT quad_id AS id FROM quads
       WHERE world_id = ? AND quad_id IN (SELECT value FROM json_each(?))${stated}`,
      [worldId, JSON.stringify(some)],
    ).catch((error: unknown) => {
      // An emptied database holds no text. The import sets it up again.
      if (isMissingTable(error)) return [];
      throw error;
    });
    for (const { id } of rows) known.add(id);
  }
  return quads.filter((_, i) => !known.has(ids[i]!));
}
