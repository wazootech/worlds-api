import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "../env";
import { authorize, forbidden } from "../lib/auth";
import { respond } from "../lib/respond";
import { setNamespaceWriteBudget } from "../lib/write-budget";
import {
  clearBudgetRoute,
  getBudgetRoute,
  setBudgetRoute,
} from "./namespace-budget/routes";
import { describeBudget } from "./namespace-budget/shared";

export function registerNamespaceBudgetRoutes(
  app: OpenAPIHono<{ Bindings: Env }>,
) {
  app.openapi(getBudgetRoute, async (c) => {
    const env = c.env as unknown as Env;
    const auth = await authorize(c.req.raw, env);
    if (!auth.admin) return forbidden("Admin key required");
    return respond(c, await describeBudget(env, c.req.param("namespace")));
  });

  app.openapi(setBudgetRoute, async (c) => {
    const env = c.env as unknown as Env;
    const auth = await authorize(c.req.raw, env);
    if (!auth.admin) return forbidden("Admin key required");
    const namespace = c.req.param("namespace");
    const { dailyRows } = c.req.valid("json");
    await setNamespaceWriteBudget(env, namespace, dailyRows);
    return respond(c, await describeBudget(env, namespace));
  });

  app.openapi(clearBudgetRoute, async (c) => {
    const env = c.env as unknown as Env;
    const auth = await authorize(c.req.raw, env);
    if (!auth.admin) return forbidden("Admin key required");
    const namespace = c.req.param("namespace");
    await setNamespaceWriteBudget(env, namespace, null);
    return respond(c, await describeBudget(env, namespace));
  });
}
