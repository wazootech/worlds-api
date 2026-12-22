import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "@/env";
import { authorize, forbidden } from "@/lib/auth";
import { respond } from "@/lib/respond";
import {
  describeStorageLimit,
  setNamespaceStorageLimit,
} from "@/lib/world-storage/namespace-limit";
import {
  getStorageLimitRoute,
  setStorageLimitRoute,
} from "./namespace-storage/routes";

/** registerNamespaceStorageRoutes installs the platform's storage limit calls. */
export function registerNamespaceStorageRoutes(
  app: OpenAPIHono<{ Bindings: Env }>,
) {
  app.openapi(getStorageLimitRoute, async (c) => {
    const env = c.env as unknown as Env;
    const auth = await authorize(c.req.raw, env);
    if (!auth.admin) return forbidden("Admin key required");
    return respond(
      c,
      await describeStorageLimit(env, c.req.param("namespace")),
    );
  });

  app.openapi(setStorageLimitRoute, async (c) => {
    const env = c.env as unknown as Env;
    const auth = await authorize(c.req.raw, env);
    if (!auth.admin) return forbidden("Admin key required");
    const namespace = c.req.param("namespace");
    await setNamespaceStorageLimit(
      env,
      namespace,
      c.req.valid("json").worldBytes,
    );
    return respond(c, await describeStorageLimit(env, namespace));
  });
}
