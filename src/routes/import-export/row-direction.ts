import type { Quad } from "@rdfjs/types";
import { DataFactory } from "@wazootech/sparql-engine/data-model";

/**
 * withDirection restores the base direction of an RDF 1.2 literal that the
 * quads table stores in `o_direction` (worlds-cloudflare 0.15.16 and later).
 * Rows without a direction, and objects that aren't language-tagged literals,
 * come back unchanged.
 */
export function withDirection(quad: Quad, direction?: string | null): Quad {
  const object = quad.object;
  if (direction !== "ltr" && direction !== "rtl") return quad;
  if (object.termType !== "Literal" || !object.language) return quad;
  return DataFactory.quad(
    quad.subject,
    quad.predicate,
    DataFactory.literal(object.value, {
      language: object.language,
      direction,
    }),
    quad.graph,
  );
}
