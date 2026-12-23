import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { Env } from "@/env";
import { authorize, forbidden } from "@/lib/auth";
import { activateConnection, startEmpty } from "@/lib/connections/activate";
import { checkConnection } from "@/lib/connections/check";
import { answerConnection } from "@/lib/connections/errors";
import { prepareConnection } from "@/lib/connections/prepare";
import { removeConnection } from "@/lib/connections/remove";
import { connectionView, listConnections } from "@/lib/connections/view";
import { WORKER_FILE } from "@/lib/connections/worker-file.gen";
import { respond } from "@/lib/respond";
import { withSchema } from "@/lib/schema-recovery";
import {
  activateRoute,
  getRoute,
  listRoute,
  prepareRoute,
  removeRoute,
  startEmptyRoute,
} from "./connections/routes";

type App = OpenAPIHono<{ Bindings: Env }>;

/** Runs a request of the platform, and nobody else's. */
async function asAdmin(
  c: Context<{ Bindings: Env }>,
  run: (env: Env) => Promise<object>,
): Promise<ReturnType<typeof respond>> {
  const env = c.env as unknown as Env;
  const auth = await authorize(c.req.raw, env);
  if (!auth.admin) return forbidden("Admin key required");
  return answerConnection(c, async () =>
    // Each of them can be repeated.
    respond(c, await withSchema(env.DB, () => run(env))),
  );
}

/** registerConnectionRoutes installs docs/connector-setup-api.md. */
export function registerConnectionRoutes(app: App) {
  app.openapi(prepareRoute, (c) =>
    asAdmin(c, async (env) => {
      const { namespace } = c.req.valid("param");
      const { cloudflareAccountId, replaceKey } = c.req.valid("json");
      const { row, key } = await prepareConnection(
        env,
        namespace,
        cloudflareAccountId,
        replaceKey,
      );
      return {
        connection: connectionView(row),
        name: row.name,
        workerName: key.worker_name,
        keys: JSON.stringify({ [key.key_id]: key.public_key }),
        worker: WORKER_FILE,
      };
    }),
  );
  app.openapi(listRoute, (c) =>
    asAdmin(c, async (env) => {
      const rows = await listConnections(env, c.req.valid("param").namespace);
      return { connections: rows.map((row) => connectionView(row)) };
    }),
  );
  app.openapi(getRoute, (c) =>
    asAdmin(c, async (env) => {
      const { namespace, connection } = c.req.valid("param");
      const { row, check } = await checkConnection(env, namespace, connection);
      return { connection: connectionView(row, check) };
    }),
  );
  app.openapi(removeRoute, (c) =>
    asAdmin(c, async (env) => {
      const { namespace, connection } = c.req.valid("param");
      const row = await removeConnection(env, namespace, connection);
      return { connection: connectionView(row) };
    }),
  );
  app.openapi(activateRoute, (c) =>
    asAdmin(c, async (env) => {
      const { namespace, connection } = c.req.valid("param");
      const input = c.req.valid("json");
      const done = await activateConnection(env, namespace, connection, input);
      return { connection: connectionView(done.row, done.check) };
    }),
  );
  app.openapi(startEmptyRoute, (c) =>
    asAdmin(c, async (env) => {
      const { namespace, connection } = c.req.valid("param");
      const input = c.req.valid("json");
      const done = await startEmpty(env, namespace, connection, input);
      return {
        connection: connectionView(done.row, done.check),
        removedWorldIds: done.removedWorldIds,
      };
    }),
  );
}
