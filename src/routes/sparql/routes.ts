import { storageLimitResponses } from "@/lib/world-storage/failure";
import { createRoute, z } from "@hono/zod-openapi";
import {
  ErrorResponseSchema,
  SparqlRequestSchema,
  worldIdParam,
} from "@/lib/schemas";
import { EmbeddingFailureResponseSchema } from "@/lib/embeddings/failure";
import { ERROR_CATALOG } from "@/lib/error-catalog";
import { concurrentWriteResponses } from "@/lib/concurrent-writes";
import { shaclFailureResponses } from "@/lib/shacl-failure";
import { TRUNCATED_HEADER } from "./helpers";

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
          schema: ErrorResponseSchema,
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
    "Execute a SPARQL 1.1 query (SELECT, ASK, or UPDATE) against a world's RDF graph. SELECT and ASK require the data:read scope; SPARQL UPDATE (INSERT, DELETE, CLEAR, DROP, and the other update forms) requires data:write, and a key without it receives 403 before the update runs. An unparseable query returns 400 INVALID_ARGUMENT. SELECT results are limited by the server-configured maximum. Queries that exceed the configured time limit return 504 QUERY_TIMEOUT. Reduce the work and check state before replaying an update. A query or update that builds more rows than the configured limit while it runs is stopped with 400 QUERY_TOO_LARGE, and a stopped update writes nothing; long text, or much more work than usual for each row, reaches that limit with fewer rows. A SELECT result whose body would be larger than the configured number of bytes is refused with the same code, never shortened. When the server already runs as many SPARQL requests as it allows, it answers 503 SERVER_BUSY at once with Retry-After: 1; nothing ran, so retrying is safe.",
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
      description:
        "SPARQL query result: SPARQL JSON results for SELECT and ASK, or an update's SparqlUpdateResponse (see components). A SELECT returns at most the server's maximum number of results (1,000 on the hosted API). When there are more, the X-Results-Truncated header is true; the body is the same standard JSON either way.",
      headers: z.object({
        [TRUNCATED_HEADER]: z.literal("true").optional().openapi({
          description:
            "Sent only when a SELECT has more results than the server returns, so results are missing from the body. Without it, the answer is complete. To read every result, page from the start with ORDER BY, LIMIT and OFFSET in the query.",
          example: "true",
        }),
      }),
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
          schema: ErrorResponseSchema,
        },
      },
    },
    ...concurrentWriteResponses,
    ...storageLimitResponses,
    ...shaclFailureResponses,
    [ERROR_CATALOG.QUERY_TIMEOUT.status]: {
      description:
        "The query exceeded its time limit (QUERY_TIMEOUT). Reduce the query's work before resubmitting.",
      content: { "application/json": { schema: ErrorResponseSchema } },
    },
    503: {
      description:
        "The server is busy with other SPARQL requests (SERVER_BUSY). The request did not run; retry after the seconds in the Retry-After header.",
      headers: z.object({
        "Retry-After": z.string().openapi({
          description: "Seconds to wait before retrying.",
          example: "1",
        }),
      }),
      content: {
        "application/json": { schema: ErrorResponseSchema },
      },
    },
    429: {
      description:
        "The namespace has used its daily database write budget (WRITE_BUDGET_EXCEEDED). Nothing was written; it resets at 00:00 UTC. Reads are unaffected. A 429 EMBEDDING_BUDGET_EXCEEDED means the daily embedding budget ran out during the write; nothing was written.",
      content: {
        "application/json": { schema: ErrorResponseSchema },
      },
    },
    502: {
      description:
        "The embedding service failed or returned vectors of the wrong length (EMBEDDING_FAILED; reason says which class). Nothing was written. Use retryable and reason to decide when to retry. Worlds that are not embedding-enabled (stale or no credential) are written keyword-only and never return this.",
      content: {
        "application/json": { schema: EmbeddingFailureResponseSchema },
      },
    },
  },
});
