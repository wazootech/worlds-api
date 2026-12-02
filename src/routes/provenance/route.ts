import { createRoute } from "@hono/zod-openapi";
import {
  ErrorResponseSchema,
  ProvenanceRequestSchema,
  ProvenanceResponseSchema,
  worldIdParam,
} from "../../lib/schemas";

const errorContent = { "application/json": { schema: ErrorResponseSchema } };

export const provenanceRoute = createRoute({
  method: "post",
  path: "/worlds/{worldId}/provenance",
  tags: ["Provenance"],
  operationId: "queryWorldProvenance",
  summary: "Read provenance",
  description:
    "Returns when a subject's facts were written, by which API key, from what source, and which fact each one replaced. One row per event, newest first within a fact, so the first row of a fact is normally the write that made it current. If it is a remove, the fact was written again while provenance was off, or is now inferred. A fact with many events can fill the limit by itself; narrow by predicate to reach the others. Only facts the world holds now are returned, and earlier values are not kept: replacesFactId identifies the replaced fact but not what it said. Facts written before provenance was turned on, and inferred facts, come back without type, time or writer.",
  "x-mint": { metadata: { title: "Read provenance" } },
  security: [{ bearerWorldsToken: [] }],
  request: {
    params: worldIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: ProvenanceRequestSchema } },
    },
  },
  responses: {
    200: {
      description: "Provenance records",
      content: { "application/json": { schema: ProvenanceResponseSchema } },
    },
    400: { description: "Bad request", content: errorContent },
    404: { description: "Not found", content: errorContent },
    409: {
      description:
        "Provenance is not turned on for this world (PROVENANCE_NOT_ENABLED).",
      content: errorContent,
    },
  },
});
