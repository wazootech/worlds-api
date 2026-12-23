import { storageLimitResponses } from "@/lib/world-storage/failure";
import { createRoute } from "@hono/zod-openapi";
import {
  ErrorResponseSchema,
  ImportRequestSchema,
  ImportCountsSchema,
  worldIdParam,
} from "@/lib/schemas";
import { EmbeddingFailureResponseSchema } from "@/lib/embeddings/failure";
import { vectorsBadRequest } from "@/lib/embeddings/vectors-unusable";
import { concurrentWriteResponses } from "@/lib/concurrent-writes";
import { shaclFailureResponses } from "@/lib/shacl-failure";
import { WarningFieldsSchema } from "@/lib/shacl-warnings";

const ImportResponseSchema = ImportCountsSchema.extend(
  WarningFieldsSchema.shape,
).openapi("ImportResponse");

export const importRoute = createRoute({
  method: "post",
  path: "/worlds/{worldId}/import",
  tags: ["ImportExport"],
  operationId: "importWorld",
  summary: "Import graph data",
  description:
    "Import RDF data into a world. Accepts Turtle (the default), TriG, N-Triples, N-Quads, or N3 payloads; application/json quad rows; or text/plain chunks. Quads are stored in the world's Cloudflare D1 database and indexed for vector search.",
  "x-mint": { metadata: { title: "Import graph data" } },
  security: [{ bearerWorldsToken: [] }],
  request: {
    params: worldIdParam,
    body: {
      required: true,
      content: {
        "application/json": { schema: ImportRequestSchema },
      },
    },
  },
  responses: {
    200: {
      description: "Import result",
      content: {
        "application/json": { schema: ImportResponseSchema },
      },
    },
    ...vectorsBadRequest,
    415: {
      description:
        "The request body isn't application/json, or its contentType isn't supported (UNSUPPORTED_CONTENT_TYPE). Nothing was written.",
      content: {
        "application/json": { schema: ErrorResponseSchema },
      },
    },
    409: {
      ...concurrentWriteResponses[409],
      description: `${concurrentWriteResponses[409].description} Or the import has vectors and the namespace has no active key for the world's embedding model (EMBEDDING_CREDENTIAL_REQUIRED).`,
    },
    ...storageLimitResponses,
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
        "The embedding service failed or returned vectors of the wrong length (EMBEDDING_FAILED; reason says which class). Nothing was written. Use retryable and reason to decide when to retry. Worlds that are not embedding-enabled (stale or no credential) are written keyword-only and never return this.",
      content: {
        "application/json": { schema: EmbeddingFailureResponseSchema },
      },
    },
  },
});
