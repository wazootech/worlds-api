import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "@/env";
import { authorize, forbidden } from "@/lib/auth";
import { getDb, query } from "@/lib/db";
import { respond } from "@/lib/respond";
import { ErrorResponseSchema } from "@/lib/schemas";
import { forbiddenResponse, namespaceParam } from "./namespace-budget/shared";

/** The most worlds one request can ask about. */
const MAX_IDS = 100;

const DeletedWorldsSchema = z
  .object({
    worlds: z.array(
      z.object({
        id: z.string(),
        deleteTime: z.string().nullable().openapi({
          description: "ISO 8601 timestamp when the world was deleted.",
        }),
        expireTime: z.string().nullable().openapi({
          description:
            "ISO 8601 timestamp until which the world can be restored.",
        }),
      }),
    ),
  })
  .openapi("DeletedWorlds");

const deletedWorldsRoute = createRoute({
  method: "get",
  path: "/admin/namespaces/{namespace}/deleted-worlds",
  tags: ["Admin"],
  operationId: "getDeletedWorlds",
  summary: "Get which worlds of a namespace are deleted",
  description:
    "Admin-only. Returns which of the given worlds are deleted, and until when they can be restored. Purged worlds are included. A world that is not in the answer is not deleted, or not known in this namespace.",
  "x-mint": { metadata: { title: "Get deleted worlds" } },
  security: [{ bearerWorldsToken: [] }],
  request: {
    params: namespaceParam,
    query: z.object({
      worldIds: z
        .string()
        .transform((ids) => ids.split(","))
        .pipe(z.array(z.string().min(1).max(64)).max(MAX_IDS))
        .openapi({
          type: "string",
          description: `World IDs, separated by commas. At most ${MAX_IDS}.`,
        }),
    }),
  },
  responses: {
    200: {
      description: "The deleted ones among the given worlds",
      content: { "application/json": { schema: DeletedWorldsSchema } },
    },
    400: {
      description: "No world ID was sent, or too many.",
      content: { "application/json": { schema: ErrorResponseSchema } },
    },
    403: forbiddenResponse,
  },
});

/**
 * registerDeletedWorldsRoute installs the call with which the platform keeps its
 * own list of worlds right: a world's key can delete it here directly.
 */
export function registerDeletedWorldsRoute(
  app: OpenAPIHono<{ Bindings: Env }>,
) {
  app.openapi(deletedWorldsRoute, async (c) => {
    const env = c.env as unknown as Env;
    const auth = await authorize(c.req.raw, env);
    if (!auth.admin) return forbidden("Admin key required");
    const worlds = await query<
      z.infer<typeof DeletedWorldsSchema>["worlds"][0]
    >(
      getDb(env),
      `SELECT world_id AS id, delete_time AS deleteTime, expire_time AS expireTime FROM worlds
       WHERE namespace = ? AND state = 'deleted' AND world_id IN (SELECT value FROM json_each(?))`,
      [c.req.param("namespace"), JSON.stringify(c.req.valid("query").worldIds)],
    );
    return respond(c, { worlds });
  });
}
