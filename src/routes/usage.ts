import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "../env";
import { authorize, SCOPE_DATA_READ, unauthorized } from "../lib/auth";
import { getDb } from "../lib/db";
import { respond } from "../lib/respond";
import { readUsage, usageWindow } from "../lib/world-usage";
import { forbidden } from "./namespace-budget/shared";
import { namespaceUsageRoute, worldUsageRoute } from "./usage/routes";
import { requireWorldAccess, resolveWorldRow } from "./worlds/shared";

const badWindow = (message: string) => ({
  error: { code: "INVALID_ARGUMENT", message },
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
      return respond(
        c,
        { error: { code: "NOT_FOUND", message: "World not found" } },
        404,
      );
    }
    const accessErr = requireWorldAccess(auth, row, worldId, SCOPE_DATA_READ);
    if (accessErr) return accessErr;

    const window = usageWindow(c.req.valid("query"));
    if (typeof window === "string") return respond(c, badWindow(window), 400);
    return respond(c, {
      worldId,
      ...(await readUsage(env, { worldId }, window)),
    });
  });

  app.openapi(namespaceUsageRoute, async (c) => {
    const env = c.env as unknown as Env;
    const auth = await authorize(c.req.raw, env);
    if (!auth.admin) return respond(c, forbidden(), 403);

    const namespace = c.req.param("namespace");
    const window = usageWindow(c.req.valid("query"));
    if (typeof window === "string") return respond(c, badWindow(window), 400);
    return respond(c, {
      namespace,
      ...(await readUsage(env, { namespace }, window)),
    });
  });
}
