import { respondError } from "@/lib/error-response";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "@/env";
import { getDb, query } from "@/lib/db";
import {
  authorize,
  forbidden,
  forbiddenScope,
  hasScope,
  SCOPE_DATA_READ,
  unauthorized,
} from "@/lib/auth";
import { loadInferenceSettings } from "@/lib/inference";
import { loadProvenanceWorlds } from "@/lib/provenance";
import { loadUncheckedWorlds } from "@/lib/shacl";
import { loadEmbeddingStatuses } from "@/lib/embeddings/store";
import { respond } from "@/lib/respond";
import { getRoute, listRoute } from "./routes-read";
import {
  loadWorldResource,
  requireWorldAccess,
  resolveWorldRow,
  worldResource,
  type WorldRow,
} from "./shared";

export function registerListWorlds(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(listRoute, async (c) => {
    const env = c.env as unknown as Env;
    const auth = await authorize(c.req.raw, env);
    const db = getDb(env);

    if (!auth.admin && !auth.namespace) return unauthorized();
    // Namespace-level route: a world-scoped key is limited to one world.
    if (!auth.admin && auth.worldId) {
      return forbidden("A namespace-scoped API key is required to list worlds");
    }
    if (!hasScope(auth, SCOPE_DATA_READ)) {
      return forbiddenScope(SCOPE_DATA_READ);
    }

    const rows = await query<WorldRow>(
      db,
      auth.admin
        ? "SELECT * FROM worlds WHERE state != 'deleted' ORDER BY create_time DESC"
        : "SELECT * FROM worlds WHERE namespace = ? AND state != 'deleted' ORDER BY create_time DESC",
      auth.admin ? [] : [auth.namespace!],
    );
    const statuses = await loadEmbeddingStatuses(env, rows ?? []);
    const namespace = auth.admin ? undefined : auth.namespace!;
    const inference = await loadInferenceSettings(env, namespace);
    const provenance = await loadProvenanceWorlds(env, namespace);
    const unchecked = await loadUncheckedWorlds(env, namespace);
    return respond(c, {
      worlds: (rows ?? []).map((row) =>
        worldResource(row, statuses.get(row.world_id), {
          inference: inference.get(row.world_id),
          provenance: provenance.has(row.world_id),
          shacl: !unchecked.has(row.world_id),
        }),
      ),
    });
  });
}

export function registerGetWorld(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(getRoute, async (c) => {
    const env = c.env as unknown as Env;
    const worldId = c.req.param("worldId");
    const auth = await authorize(c.req.raw, env);
    const db = getDb(env);

    const row = await resolveWorldRow(db, worldId);
    if (!row) {
      return respondError(c, { code: "NOT_FOUND", message: "World not found" });
    }
    const worldAccess = requireWorldAccess(auth, row, worldId, SCOPE_DATA_READ);
    if (worldAccess) return worldAccess;

    return respond(c, {
      ...(await loadWorldResource(env, row)),
      ...(auth.admin && row.storage_id && { storageId: row.storage_id }),
    });
  });
}
