import { respondError } from "@/lib/error-response";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "@/env";
import { execute, getDb, now, queryOne } from "@/lib/db";
import { authorize, SCOPE_DATA_WRITE } from "@/lib/auth";
import { clearSdkCacheForWorld } from "@/lib/world-db";
import { respond } from "@/lib/respond";
import { withSchema } from "@/lib/schema-recovery";
import { deleteRoute, undeleteRoute } from "./routes-lifecycle";
import {
  GRACE_MS,
  loadWorldResource,
  requirePlatformAccess,
  requireWorldAccess,
  resolveWorldRow,
  type WorldRow,
} from "./shared";

export function registerDeleteWorld(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(deleteRoute, async (c) => {
    const env = c.env as unknown as Env;
    const worldId = c.req.param("worldId");
    const auth = await authorize(c.req.raw, env);
    const db = getDb(env);

    const row = await resolveWorldRow(db, worldId);
    if (!row) {
      return respondError(c, { code: "NOT_FOUND", message: "World not found" });
    }
    const worldAccess = requireWorldAccess(
      auth,
      row,
      worldId,
      SCOPE_DATA_WRITE,
    );
    if (worldAccess) return worldAccess;

    const ts = now();
    const expireTs = new Date(Date.now() + GRACE_MS).toISOString();

    await execute(
      db,
      "UPDATE worlds SET state = 'deleted', delete_time = ?, expire_time = ?, purge_status = 'pending', update_time = ? WHERE world_id = ?",
      [ts, expireTs, ts, worldId],
    );
    clearSdkCacheForWorld(worldId);
    return c.body(null, 204);
  });
}

export function registerUndeleteWorld(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(undeleteRoute, async (c) => {
    const env = c.env as unknown as Env;
    const worldId = c.req.param("worldId");
    const auth = await authorize(c.req.raw, env);
    const db = getDb(env);

    const row = await resolveWorldRow(db, worldId, true);
    if (!row) {
      return respondError(c, {
        code: "NOT_FOUND",
        message: "Deleted world not found",
      });
    }
    const worldAccess = requirePlatformAccess(auth, row, worldId);
    if (worldAccess) return worldAccess;

    if (row.expire_time && row.expire_time < now()) {
      return respondError(c, {
        code: "WORLD_RESTORE_BLOCKED",
        message: "World has expired and cannot be restored",
      });
    }
    if (row.purge_status === "purged") {
      return respondError(c, {
        code: "WORLD_RESTORE_BLOCKED",
        message: "The facts of this world are gone, so it cannot be restored",
      });
    }

    // Its facts are not in our database, so it would come back empty.
    if (row.database_id != null) {
      return respondError(c, {
        code: "WORLD_RESTORE_BLOCKED",
        message:
          "This world was stored in a Cloudflare account that Wazoo no longer connects to, so it cannot be restored",
      });
    }

    // The conditions are part of the update, so that nothing can change between.
    const restore = () =>
      queryOne<WorldRow>(
        db,
        `UPDATE worlds SET state = 'active', delete_time = NULL, expire_time = NULL, purge_status = 'none', update_time = ?
       WHERE world_id = ? AND purge_status != 'purged'
         AND NOT EXISTS (SELECT 1 FROM deleted_namespaces dn WHERE dn.namespace = worlds.namespace)
       RETURNING *`,
        [now(), worldId],
      );
    const restored = await withSchema(db, restore);
    if (!restored) {
      // Only a deleted account, or a purge meanwhile, leaves nothing to update.
      return respondError(c, {
        code: "WORLD_RESTORE_BLOCKED",
        message:
          "The account of this world was deleted, so it cannot be restored",
      });
    }
    clearSdkCacheForWorld(worldId);
    return respond(c, await loadWorldResource(env, restored));
  });
}
