import type { BlankNode, Quad, Term } from "@rdfjs/types";
import { DataFactory } from "@wazootech/sparql-engine/data-model";
import { sha256Hex } from "@wazootech/sparql-engine/term";

/** The formats in which every blank node has a label, so parts can share it. */
export const LABELLED_FORMATS = [
  "application/n-quads",
  "application/n-triples",
];

const LABELS =
  /_:([\p{L}\p{N}_](?:[\p{L}\p{N}\p{M}_.·-]*[\p{L}\p{N}\p{M}_·-])?)/gu;

/** Thrown for a blank node without a label. Its message is for the caller. */
export class UnlabelledNodeError extends Error {
  constructor() {
    super(
      "A part of a document needs a label for every blank node. Write _:name instead of [] or ().",
    );
  }
}

/**
 * labelDocumentPart gives the blank nodes of one part of a document labels made
 * from the document's name and their own label. Every part that names the same
 * document so means the same node by a label, and no other document does.
 *
 * It takes only labels that `data` has. The parser makes up a label for `[]`,
 * the same one in every part, which would join nodes that are not the same.
 */
export function labelDocumentPart(
  quads: Quad[],
  data: string,
  document: string,
): Quad[] {
  const written = new Set(
    Array.from(data.matchAll(LABELS), ([, label]) => label),
  );
  const nodes = new Map<string, BlankNode>();

  function nodeOf(label: string): BlankNode {
    let node = nodes.get(label);
    if (!node) {
      if (!written.has(label)) throw new UnlabelledNodeError();
      const digest = sha256Hex(JSON.stringify([document, label]));
      node = DataFactory.blankNode(`d${digest.slice(0, 32)}`) as BlankNode;
      nodes.set(label, node);
    }
    return node;
  }

  function relabel<T extends Term>(term: T): T {
    if (term.termType === "BlankNode") return nodeOf(term.value) as Term as T;
    if (term.termType === "Quad") return relabelQuad(term as Quad) as Term as T;
    return term;
  }

  function relabelQuad(quad: Quad): Quad {
    return DataFactory.quad(
      relabel(quad.subject),
      quad.predicate,
      relabel(quad.object),
      relabel(quad.graph),
    ) as Quad;
  }

  return quads.map(relabelQuad);
}
