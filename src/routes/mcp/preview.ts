import { z } from "zod";
import type { Quad } from "@rdfjs/types";
import { DataFactory } from "@wazootech/sparql-engine/data-model";
import { SHAPES_GRAPHS, validateWrite } from "@wazootech/worlds-sdk/shacl";

import type { Env } from "@/env";
import { readQuads, type QuadRange } from "@/routes/import-export/export-rows";
import { factStore, type WorldPlace } from "@/lib/fact-store";
import type { WorldDatabaseRef } from "@/lib/world-db";

// Require a scheme and exclude characters forbidden in SPARQL IRI references.
// Accepts "urn:ethan" and "https://example.org/日本語".
// Rejects "example.org/person", "urn:", "urn:two words" and "urn:x>".
const ABSOLUTE_IRI_PATTERN =
  /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s<>"{}|^`\\\p{Cc}]+$/u;

const iri = z.string().max(2048).regex(ABSOLUTE_IRI_PATTERN);
const term = z.union([z.string().max(8192), z.strictObject({ iri })]);
const fact = z.strictObject({
  subject: iri,
  predicate: iri,
  object: term,
  graph: iri.optional(),
});
/** requestSchema limits the internal bridge to exact changes. */
export const requestSchema = z.strictObject({
  change: z.discriminatedUnion("kind", [
    fact.extend({ kind: z.literal("update"), previousObject: term.optional() }),
    fact.extend({ kind: z.literal("delete") }),
    z.strictObject({ kind: z.literal("drop") }),
  ]),
  revision: z.string().max(512).optional(),
});
type Change = z.output<typeof requestSchema>["change"];
const { quad, namedNode, literal } = DataFactory;

function asQuad(f: z.output<typeof fact>): Quad {
  return quad(
    namedNode(f.subject),
    namedNode(f.predicate),
    typeof f.object === "string" ? literal(f.object) : namedNode(f.object.iri),
    f.graph ? namedNode(f.graph) : undefined,
  );
}

/** plan computes set differences and checks them without committing a patch. */
export function plan(facts: Quad[], change: Change) {
  const has = (q: Quad) => facts.some((x) => q.equals(x));
  const insertions: Quad[] = [],
    deletions: Quad[] = [];
  if (change.kind === "drop") return { insertions, deletions };
  const next = asQuad(change);
  const old =
    change.kind === "delete"
      ? next
      : change.previousObject === undefined
        ? undefined
        : asQuad({ ...change, object: change.previousObject });
  if (old && !has(old)) return { insertions, deletions };
  if (change.kind === "update" && old?.equals(next))
    return { insertions, deletions };
  if (old) deletions.push(old);
  if (change.kind === "update" && !has(next)) insertions.push(next);
  return { insertions, deletions };
}

/** PreviewLimit means even a targeted read needs more than one bounded page. */
export class PreviewLimit extends Error {}

/** factsFor reads only the terms needed to compute or validate the patch. */
export async function factsFor(
  env: Env,
  world: WorldPlace,
  terms: QuadRange["terms"],
  predicate?: string,
) {
  const { worldId } = world;
  const { db } = factStore(env, world);
  const page = await readQuads(db, { worldId, terms, predicate });
  if (page.more) throw new PreviewLimit();
  return page.quads;
}

/** validatePlan checks the proposed delta against the stored shapes. */
export async function validatePlan(
  env: Env,
  ref: WorldDatabaseRef,
  patch: ReturnType<typeof plan>,
) {
  if (ref.shacl === false) return { warnings: [] };
  return validateWrite({
    patch,
    source: {
      shapes: async () =>
        factsFor(env, ref, { column: "g", values: [...SHAPES_GRAPHS] }),
      outgoing: async ({ subjects, predicates }) =>
        (
          await factsFor(env, ref, {
            column: "s",
            values: subjects.map((t) => t.value),
          })
        ).filter(
          (q) =>
            subjects.some((s) => s.equals(q.subject)) &&
            (!predicates || predicates.includes(q.predicate.value)),
        ),
      incoming: async ({ objects, predicate }) =>
        (
          await factsFor(
            env,
            ref,
            { column: "o", values: objects.map((t) => t.value) },
            predicate,
          )
        ).filter(
          (q) =>
            q.predicate.value === predicate &&
            objects.some((o) => o.equals(q.object)),
        ),
    },
  });
}
