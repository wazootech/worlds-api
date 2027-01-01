import { DataFactory } from "@wazootech/sparql-engine/data-model";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Quad } from "@rdfjs/types";
import { serializeTurtle } from "@wazootech/sparql-engine";
import type { Env } from "@/env";
import {
  authorize,
  requireAccess,
  SCOPE_DATA_READ,
  SCOPE_DATA_WRITE,
} from "@/lib/auth";
import { getWorldSdk, resolveWorldDatabase } from "@/lib/world-db";
import { isShaclError, shaclFailureResponse } from "@/lib/shacl-failure";
import { writeProvenance } from "@/lib/provenance";
import { worldWriteRefusal } from "@/lib/write-budget";
import { respondError } from "@/lib/error-response";
import { commitGuard, currentRevision } from "@/lib/world-revision";
import { countWorldUsage } from "@/lib/world-usage";

import { executeSparql } from "@/routes/sparql/execute";

import {
  factsFor,
  PreviewLimit,
  plan,
  requestSchema,
  validatePlan,
} from "./preview";
import { stale, dropWorld } from "./revision";

function describe(quads: Quad[]) {
  return quads.map((q) => serializeTurtle([q], { format: "n-quads" }).trim());
}
function block(quads: Quad[]) {
  const graph = quads[0]?.graph.value;
  const triple = serializeTurtle(
    quads.map((q) => DataFactory.quad(q.subject, q.predicate, q.object)),
    { format: "n-triples" },
  ).trim();
  return graph ? `GRAPH <${graph}> { ${triple} }` : triple;
}

/** registerMcpChanges installs the internal world-scoped preview and commit bridge. */
export function registerMcpChanges(app: OpenAPIHono<{ Bindings: Env }>) {
  app.post("/worlds/:worldId/mcp", async (c) => {
    const env = c.env;
    const id = c.req.param("worldId");
    const auth = await authorize(c.req.raw, env);
    const ref = await resolveWorldDatabase(env, id);
    if (!ref)
      return respondError(c, { code: "NOT_FOUND", message: "World not found" });
    const denied = requireAccess(auth, ref.namespace, id, SCOPE_DATA_READ);
    if (denied) return denied;
    const parsed = requestSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success)
      return respondError(c, {
        code: "INVALID_ARGUMENT",
        message: "Invalid MCP change",
      });
    const { change, revision } = parsed.data;
    if (revision !== undefined) {
      const refused = requireAccess(auth, ref.namespace, id, SCOPE_DATA_WRITE);
      if (refused) return refused;
      const budget = await worldWriteRefusal(env, ref);
      if (budget) return respondError(c, budget.error);
    }
    if (ref.inference?.enabled && change.kind !== "drop")
      return respondError(c, {
        code: "INVALID_ARGUMENT",
        message: "MCP cannot preview inferred changes",
      });
    countWorldUsage(c, id, { requests: 1 });
    await getWorldSdk(env, ref);
    const stamp = await currentRevision(env, ref);
    if (!stamp || (revision !== undefined && stamp !== revision))
      return stale();
    if (change.kind === "drop") return dropWorld(c, ref, stamp, revision);
    try {
      const quads = await factsFor(
        env,
        ref,
        { column: "s", values: [change.subject] },
        change.predicate,
      );
      const patch = plan(quads, change);
      const added = describe(patch.insertions),
        removed = describe(patch.deletions);
      if (revision === undefined) {
        try {
          const { warnings } = await validatePlan(env, ref, patch);
          if ((await currentRevision(env, ref)) !== stamp) return stale();
          return c.json({
            revision: stamp,
            added,
            removed,
            violations: [],
            warnings,
          });
        } catch (error) {
          if (!isShaclError(error)) throw error;
          if (error.name !== "ShaclViolationError")
            return shaclFailureResponse(c, error);
          return c.json({
            revision: stamp,
            added,
            removed,
            violations: error.violations.slice(0, 20),
          });
        }
      }
      if ((await currentRevision(env, ref)) !== stamp) return stale();
      if (!added.length && !removed.length)
        return c.json({ ok: true, changed: false });
      const sdk = await getWorldSdk(env, ref, undefined, {
        guard: commitGuard(env, ref, stamp),
      });
      const query = [
        removed.length ? `DELETE { ${block(patch.deletions)} }` : "",
        added.length ? `INSERT { ${block(patch.insertions)} }` : "",
        "WHERE {}",
      ].join(" ");
      countWorldUsage(c, id, { sparqlRuns: 1 });
      const result = await executeSparql(c, env, sdk, ref, query, {
        provenance: writeProvenance(ref, auth, "mcp"),
      });
      if (!result.ok && (await currentRevision(env, ref)) !== stamp)
        return stale();
      return result;
    } catch (error) {
      if (error instanceof PreviewLimit)
        return respondError(c, {
          code: "QUERY_TOO_LARGE",
          message: "The affected facts exceed the MCP preview limit.",
        });
      throw error;
    }
  });
}
