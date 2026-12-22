import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "@/env";
import { authorize, forbidden } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { respond } from "@/lib/respond";
import { forbiddenResponse } from "./namespace-budget/shared";

/** What Cloudflare allows one D1 database on Workers Paid; it can't be raised. */
const D1_MAX_BYTES = 10_000_000_000;

const DatabaseSizeSchema = z
  .object({
    bytes: z.number().int().nonnegative().openapi({
      description: "Size of the database that all worlds share.",
    }),
    maxBytes: z.number().int().positive().openapi({
      description: "The most it can hold.",
    }),
  })
  .openapi("DatabaseSize");

const databaseSizeRoute = createRoute({
  method: "get",
  path: "/admin/database-size",
  tags: ["Admin"],
  operationId: "getDatabaseSize",
  summary: "Get the size of the shared database",
  description:
    "Admin-only. Returns how large the database that all worlds share is, and how large it can get.",
  "x-mint": { metadata: { title: "Get database size" } },
  security: [{ bearerWorldsToken: [] }],
  responses: {
    200: {
      description: "The size and its limit",
      content: { "application/json": { schema: DatabaseSizeSchema } },
    },
    403: forbiddenResponse,
  },
});

/** registerDatabaseSizeRoute installs the call that the size alert reads. */
export function registerDatabaseSizeRoute(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(databaseSizeRoute, async (c) => {
    const env = c.env as unknown as Env;
    const auth = await authorize(c.req.raw, env);
    if (!auth.admin) return forbidden("Admin key required");
    // D1 reports its size with every query.
    const { meta } = await getDb(env).prepare("SELECT 1").all();
    if (!Number.isSafeInteger(meta.size_after)) {
      throw new Error("D1 did not report its size");
    }
    return respond(c, { bytes: meta.size_after, maxBytes: D1_MAX_BYTES });
  });
}
