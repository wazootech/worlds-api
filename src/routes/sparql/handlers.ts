import { respondError } from "../../lib/error-response";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "../../env";
import {
  authorize,
  requireAccess,
  SCOPE_DATA_READ,
  SCOPE_DATA_WRITE,
  unauthorized,
} from "../../lib/auth";
import { sparqlMaxQueryLength } from "../../lib/abuse";
import { writeProvenance } from "../../lib/provenance";
import { getWorldSdk, resolveWorldDatabase } from "../../lib/world-db";
import { countWorldUsage } from "../../lib/world-usage";
import { writeBudgetRefusal } from "../../lib/write-budget";
import { executeSparql } from "./execute";
import { classifySparql } from "./helpers";
import { sparqlNoWorldRoute, sparqlWorldRoute } from "./routes";

export function registerSparqlNoWorld(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(sparqlNoWorldRoute, async (c) => {
    return respondError(c, {
      code: "INVALID_ARGUMENT",
      message: "Use /worlds/:worldId/sparql to query one World",
    });
  });
}

export function registerSparqlWorld(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(sparqlWorldRoute, async (c) => {
    const env = c.env as unknown as Env;
    const worldId = c.req.param("worldId");
    const auth = await authorize(c.req.raw, env);
    const body = c.req.valid("json");

    if (!auth.admin && !auth.namespace) return unauthorized();

    const ref = await resolveWorldDatabase(env, worldId);
    if (!ref) {
      return respondError(c, {
        code: "NOT_FOUND",
        message: "World database not found",
      });
    }

    // Namespace and world first, so a foreign key learns nothing about the
    // query; the scope check waits until the query is classified below.
    const ownerErr = requireAccess(auth, ref.namespace, worldId);
    if (ownerErr) return ownerErr;

    if (!body.query) {
      return respondError(c, {
        code: "INVALID_ARGUMENT",
        message: "query is required",
      });
    }

    const maxQueryLength = sparqlMaxQueryLength(env);
    if (body.query.length > maxQueryLength) {
      return respondError(c, {
        code: "QUERY_TOO_LARGE",
        message: `SPARQL query exceeds the ${maxQueryLength} character limit`,
      });
    }

    // Classify before authorizing: an update mutates the world, so it needs
    // data:write like import. Deciding from the result kind would be too
    // late, since the update has already run by then.
    let isUpdate: boolean;
    try {
      isUpdate = classifySparql(body.query) === "update";
    } catch (error) {
      return respondError(c, {
        code: "INVALID_ARGUMENT",
        message:
          error instanceof Error ? error.message : "Invalid SPARQL query",
      });
    }

    const accessErr = requireAccess(
      auth,
      ref.namespace,
      worldId,
      isUpdate ? SCOPE_DATA_WRITE : SCOPE_DATA_READ,
    );
    if (accessErr) return accessErr;
    countWorldUsage(c, worldId, { requests: 1 });

    const refusal = isUpdate
      ? await writeBudgetRefusal(env, ref.namespace)
      : null;
    if (refusal) {
      return respondError(c, refusal.error);
    }

    const client = await getWorldSdk(env, ref);
    const provenance = isUpdate ? writeProvenance(ref, auth) : undefined;
    countWorldUsage(c, worldId, { sparqlRuns: 1 });
    return executeSparql(c, env, client, worldId, body.query, provenance);
  });
}
