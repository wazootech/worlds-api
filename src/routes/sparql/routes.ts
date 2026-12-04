import { createRoute, z } from "@hono/zod-openapi";
import {
  ErrorResponseSchema,
  SparqlRequestSchema,
  worldIdParam,
} from "../../lib/schemas";
import { EmbeddingFailureResponseSchema } from "../../lib/embeddings/failure";
import { concurrentWriteResponses } from "../../lib/concurrent-writes";
import { shaclFailureResponses } from "../../lib/shacl-failure";

export const sparqlNoWorldRoute = createRoute({
  method: "post",
  path: "/worlds/sparql",
  tags: ["SPARQL"],
  operationId: "sparqlNoWorld",
  summary: "SPARQL without world",
  description:
    "Always returns 400. Use POST /worlds/{worldId}/sparql to execute a SPARQL query against a specific world.",
  "x-mint": { metadata: { title: "SPARQL without world" } },
  security: [{ bearerWorldsToken: [] }],
  responses: {
    400: {
      description: "Must specify a World",
      content: {
        "application/json": {
          schema: z.object({
            error: z.object({ code: z.string(), message: z.string() }),
          }),
        },
      },
    },
  },
});

export const sparqlWorldRoute = createRoute({
  method: "post",
  path: "/worlds/{worldId}/sparql",
  tags: ["SPARQL"],
  operationId: "sparqlWorld",
  summary: "Execute SPARQL query",
  description:
    "Execute a SPARQL 1.1 query (SELECT, ASK, or UPDATE) against a world's RDF graph. SELECT and ASK require the data:read scope; SPARQL UPDATE (INSERT, DELETE, CLEAR, DROP, and the other update forms) requires data:write, and a key without it receives 403 before the update runs. An unparseable query returns 400 INVALID_ARGUMENT. SELECT results are limited by the server-configured maximum. Queries time out after the configured limit.",
  "x-mint": { metadata: { title: "Execute SPARQL query" } },
  security: [{ bearerWorldsToken: [] }],
  request: {
    params: worldIdParam,
    body: {
      required: true,
      content: {
        "application/json": { schema: SparqlRequestSchema },
      },
    },
  },
  responses: {
    200: {
      description: "SPARQL query result",
      content: {
        "application/json": {
          schema: z.any(),
        },
      },
    },
    400: {
      description: "Bad request",
      content: {
        "application/json": {
          schema: z.object({
            error: z.object({ code: z.string(), message: z.string() }),
          }),
        },
      },
    },
    ...concurrentWriteResponses,
    ...shaclFailureResponses,
    429: {
      description:
        "The namespace has used its daily database write budget (WRITE_BUDGET_EXCEEDED). Nothing was written; it resets at 00:00 UTC. Reads are unaffected. A 429 EMBEDDING_BUDGET_EXCEEDED means the daily embedding budget ran out during the write; nothing was written.",
      content: {
        "application/json": { schema: ErrorResponseSchema },
      },
    },
    502: {
      description:
        "The embedding service failed or returned vectors of the wrong length (EMBEDDING_FAILED; reason says which class). Nothing was written and the same request can be retried. Worlds that are not embedding-enabled (stale or no credential) are written keyword-only and never return this.",
      content: {
        "application/json": { schema: EmbeddingFailureResponseSchema },
      },
    },
  },
});
