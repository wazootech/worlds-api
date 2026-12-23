import { respondError } from "@/lib/error-response";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "@/env";
import { execute, getDb, now, queryOne } from "@/lib/db";
import { authorize, SCOPE_DATA_WRITE } from "@/lib/auth";
import { raiseVersion } from "@/lib/fact-store/raise-version";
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
    await raiseVersion(env, row);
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

    // The conditions are part of the update, so that nothing can change between.
    // An account may not have living worlds in two Cloudflare accounts: each would
    // stop it from connecting the other.
    const restore = () =>
      queryOne<WorldRow>(
        db,
        `UPDATE worlds SET state = 'active', delete_time = NULL, expire_time = NULL, purge_status = 'none', update_time = ?
       WHERE world_id = ? AND purge_status != 'purged'
         AND NOT EXISTS (SELECT 1 FROM deleted_namespaces dn WHERE dn.namespace = worlds.namespace)
         AND (database_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM connected_databases cd WHERE cd.namespace = worlds.namespace
           AND cd.database_id != worlds.database_id AND cd.state != 'disconnected'))
       RETURNING *`,
        [now(), worldId],
      );
    const restored = await withSchema(db, restore);
    if (!restored) {
      const account = await queryOne(
        db,
        "SELECT 1 FROM deleted_namespaces WHERE namespace = ?",
        [row.namespace],
      );
      if (account) {
        return respondError(c, {
          code: "WORLD_RESTORE_BLOCKED",
          message:
            "The account of this world was deleted, so it cannot be restored",
        });
      }
      return respondError(c, {
        code: "WORLD_RESTORE_BLOCKED",
        message:
          "This world is in a Cloudflare account that is disconnected, and another one is connected. Disconnect the other account and connect the first one again, then restore the world.",
      });
    }
    clearSdkCacheForWorld(worldId);
    return respond(c, await loadWorldResource(env, restored));
  });
}
