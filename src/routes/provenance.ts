import type { OpenAPIHono } from "@hono/zod-openapi";
import { DataFactory } from "@wazootech/sparql-engine/data-model";
import type { Env } from "../env";
import {
  authorize,
  requireAccess,
  SCOPE_DATA_READ,
  unauthorized,
} from "../lib/auth";
import { loadWriterNames, provenanceRows } from "../lib/provenance";
import { respond } from "../lib/respond";
import { getWorldSdk, resolveWorldDatabase } from "../lib/world-db";
import { countWorldUsage } from "../lib/world-usage";
import { provenanceRoute } from "./provenance/route";

export function registerProvenanceRoutes(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(provenanceRoute, async (c) => {
    const env = c.env as unknown as Env;
    const worldId = c.req.param("worldId");
    const auth = await authorize(c.req.raw, env);
    const { subject, predicate, limit } = c.req.valid("json");
    if (!auth.admin && !auth.namespace) return unauthorized();

    const ref = await resolveWorldDatabase(env, worldId);
    if (!ref) {
      return respond(
        c,
        { error: { code: "NOT_FOUND", message: "World database not found" } },
        404,
      );
    }
    const accessErr = requireAccess(
      auth,
      ref.namespace,
      worldId,
      SCOPE_DATA_READ,
    );
    if (accessErr) return accessErr;
    countWorldUsage(c, worldId, { requests: 1 });

    if (!ref.provenance) {
      return respond(
        c,
        {
          error: {
            code: "PROVENANCE_NOT_ENABLED",
            message:
              "Turn on provenance for this world (PATCH /worlds/{worldId}) before reading it",
          },
        },
        409,
      );
    }

    const sdk = await getWorldSdk(env, ref);
    // Every fact gives at least one row, so `limit` facts are always enough.
    const { results } = await sdk.provenance({
      subject: DataFactory.namedNode(subject),
      ...(predicate && { predicate: DataFactory.namedNode(predicate) }),
      limit,
    });
    const names = await loadWriterNames(env, ref.namespace, results);
    return respond(c, {
      records: provenanceRows(results, names).slice(0, limit),
    });
  });
}
