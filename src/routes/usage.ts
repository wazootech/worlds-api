import { respondError } from "../lib/error-response";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "../env";
import {
  authorize,
  forbidden,
  SCOPE_DATA_READ,
  unauthorized,
} from "../lib/auth";
import { getDb } from "../lib/db";
import { respond } from "../lib/respond";
import { readUsage, usageWindow } from "../lib/world-usage";
import { namespaceUsageRoute, worldUsageRoute } from "./usage/routes";
import { requireWorldAccess, resolveWorldRow } from "./worlds/shared";

const badWindow = (message: string) => ({
  code: "INVALID_ARGUMENT" as const,
  message,
});

export function registerUsageRoutes(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(worldUsageRoute, async (c) => {
    const env = c.env as unknown as Env;
    const worldId = c.req.param("worldId");
    const auth = await authorize(c.req.raw, env);
    if (!auth.admin && !auth.namespace) return unauthorized();

    // Suspended worlds resolve, unlike on the data routes: usage helps to see
    // why a world was suspended. Deleted ones only do for the platform.
    const row =
      (await resolveWorldRow(getDb(env), worldId)) ??
      (auth.admin ? await resolveWorldRow(getDb(env), worldId, true) : null);
    if (!row) {
      return respondError(c, { code: "NOT_FOUND", message: "World not found" });
    }
    const accessErr = requireWorldAccess(auth, row, worldId, SCOPE_DATA_READ);
    if (accessErr) return accessErr;

    const window = usageWindow(c.req.valid("query"));
    if (typeof window === "string") return respondError(c, badWindow(window));
    return respond(c, {
      worldId,
      ...(await readUsage(env, { worldId }, window)),
    });
  });

  app.openapi(namespaceUsageRoute, async (c) => {
    const env = c.env as unknown as Env;
    const auth = await authorize(c.req.raw, env);
    if (!auth.admin) return forbidden("Admin key required");

    const namespace = c.req.param("namespace");
    const window = usageWindow(c.req.valid("query"));
    if (typeof window === "string") return respondError(c, badWindow(window));
    return respond(c, {
      namespace,
      ...(await readUsage(env, { namespace }, window)),
    });
  });
}
