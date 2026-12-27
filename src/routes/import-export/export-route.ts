import { createRoute, z } from "@hono/zod-openapi";
import { vectorsBadRequest } from "@/lib/embeddings/vectors-unusable";
import {
  ErrorResponseSchema,
  ExportQuadsResponseSchema,
  exportQuery,
  worldIdParam,
} from "@/lib/schemas";

export const exportRoute = createRoute({
  method: "get",
  path: "/worlds/{worldId}/export",
  tags: ["ImportExport"],
  operationId: "exportWorld",
  summary: "Export graph data",
  description:
    "Export RDF quads from a world. Supports JSON (RDF/JSON array), Turtle, TriG, and JSON-LD output formats. Use the limit and offset query parameters for pagination.",
  "x-mint": { metadata: { title: "Export graph data" } },
  security: [{ bearerWorldsToken: [] }],
  request: {
    params: worldIdParam,
    query: exportQuery,
    headers: z.object({
      "If-None-Match": z.string().optional().openapi({
        description:
          "The ETag of an earlier export with the same query parameters. If the world hasn't changed since, the answer is 304 without a body.",
      }),
    }),
  },
  responses: {
    200: {
      description: "Export result",
      headers: z.object({
        ETag: z.string().optional().openapi({
          description:
            "Identifies the version of the world and the query parameters of this export. Compare it only for equality. A write during a long export can leave old and new facts in the body. The ETag then no longer matches, so to know that the body holds one version, ask again with If-None-Match and expect 304. There is no ETag with vectors=true. After a database is restored to an earlier time, an old ETag can match other facts: download again without If-None-Match.",
        }),
      }),
      content: {
        "application/json": { schema: ExportQuadsResponseSchema },
        "text/plain": { schema: z.any() },
        "application/n-quads": { schema: z.any() },
        "application/n-triples": { schema: z.any() },
        "text/turtle": { schema: z.any() },
        "application/trig": { schema: z.any() },
        "application/ld+json": { schema: z.any() },
      },
    },
    304: {
      description:
        "The world hasn't changed since the export that If-None-Match names. There is no body, and no facts were read.",
      headers: z.object({
        ETag: z.string().openapi({ description: "The ETag that matched." }),
      }),
    },
    ...vectorsBadRequest,
    409: {
      description:
        "The database is older than inference and can't leave out inferred facts (INFERENCE_UNAVAILABLE). An export with includeInferred=true works.",
      content: { "application/json": { schema: ErrorResponseSchema } },
    },
  },
});
