import type { Quad } from "@rdfjs/types";
import { serializeTurtle } from "@wazootech/sparql-engine";
import { serializeQuadsToTurtle, termText } from "../../lib/export-serializers";
import { TURTLE_FORMATS, type TurtleExportFormat } from "./constants";

/** The RDF formats in which documents can follow each other in one document. */
export type ConcatenableFormat = TurtleExportFormat | "application/trig";

/**
 * serializeRdf writes quads without prefixes and with their stored blank node
 * labels, so the texts of several parts of a world make one valid document.
 */
export function serializeRdf(
  format: ConcatenableFormat,
  quads: Quad[],
): string {
  return format === "application/trig"
    ? serializeQuadsToTurtle(quads)
    : serializeTurtle(quads, { format: TURTLE_FORMATS[format] });
}

/** toJsonRow is a quad as application/json exports it. */
export function toJsonRow(quad: Quad) {
  return {
    subject: termText(quad.subject),
    predicate: quad.predicate.value,
    object: termText(quad.object),
    graph:
      quad.graph.termType === "DefaultGraph" ? undefined : termText(quad.graph),
  };
}

/** toTextLine is a quad as text/plain exports it. */
export function toTextLine(quad: Quad): string {
  return `${termText(quad.subject)}\t${termText(quad.object)}`;
}
