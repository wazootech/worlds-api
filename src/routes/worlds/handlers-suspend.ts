import { respondError } from "@/lib/error-response";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "@/env";
import { getDb, now, queryOne } from "@/lib/db";
import { authorize } from "@/lib/auth";
import { raiseVersion } from "@/lib/fact-store/raise-version";
import { clearSdkCacheForWorld } from "@/lib/world-db";
import { respond } from "@/lib/respond";
import { resumeRoute, suspendRoute } from "./routes-suspend";
import {
  loadWorldResource,
  requirePlatformAccess,
  resolveWorldRow,
  type WorldRow,
} from "./shared";

export function registerSuspendWorld(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(suspendRoute, async (c) => {
    const env = c.env as unknown as Env;
    const worldId = c.req.param("worldId");
    const auth = await authorize(c.req.raw, env);
    const db = getDb(env);

    const row = await resolveWorldRow(db, worldId);
    if (!row) {
      return respondError(c, { code: "NOT_FOUND", message: "World not found" });
    }
    const worldAccess = requirePlatformAccess(auth, row, worldId);
    if (worldAccess) return worldAccess;

    // A world that was deleted meanwhile stays deleted.
    const suspended = await queryOne<WorldRow>(
      db,
      "UPDATE worlds SET state = 'suspended', update_time = ? WHERE world_id = ? AND state != 'deleted' RETURNING *",
      [now(), worldId],
    );
    if (!suspended) {
      return respondError(c, { code: "NOT_FOUND", message: "World not found" });
    }
    await raiseVersion(env, row);
    clearSdkCacheForWorld(worldId);
    return respond(c, await loadWorldResource(env, suspended));
  });
}

export function registerResumeWorld(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(resumeRoute, async (c) => {
    const env = c.env as unknown as Env;
    const worldId = c.req.param("worldId");
    const auth = await authorize(c.req.raw, env);
    const db = getDb(env);

    const row = await resolveWorldRow(db, worldId);
    if (!row) {
      return respondError(c, { code: "NOT_FOUND", message: "World not found" });
    }
    const worldAccess = requirePlatformAccess(auth, row, worldId);
    if (worldAccess) return worldAccess;

    // A world that was deleted meanwhile stays deleted.
    const resumed = await queryOne<WorldRow>(
      db,
      "UPDATE worlds SET state = 'active', update_time = ? WHERE world_id = ? AND state != 'deleted' RETURNING *",
      [now(), worldId],
    );
    if (!resumed) {
      return respondError(c, { code: "NOT_FOUND", message: "World not found" });
    }
    clearSdkCacheForWorld(worldId);
    return respond(c, await loadWorldResource(env, resumed));
  });
}
