import { createRoute } from "@hono/zod-openapi";
import {
  ErrorResponseSchema,
  worldIdParam,
  WorldResourceSchema,
} from "@/lib/schemas";
import { forbiddenResponse } from "@/routes/namespace-budget/shared";

export const deleteRoute = createRoute({
  method: "delete",
  path: "/worlds/{worldId}",
  tags: ["Worlds"],
  operationId: "deleteWorld",
  summary: "Delete world",
  description:
    "Soft-delete a world. The world enters a 30-day grace period during which it can be restored via undelete. After the grace period, the world is permanently purged.",
  "x-mint": { metadata: { title: "Delete world" } },
  security: [{ bearerWorldsToken: [] }],
  request: { params: worldIdParam },
  responses: {
    204: { description: "Deleted" },
    404: {
      description: "Not found",
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
    },
  },
});

export const undeleteRoute = createRoute({
  method: "post",
  path: "/worlds/{worldId}/undelete",
  tags: ["Worlds"],
  operationId: "undeleteWorld",
  summary: "Undelete world",
  description:
    "Admin-only: users restore a world on the platform. Restores a soft-deleted world within its 30-day grace period. Returns the restored WorldResource. Fails if the grace period has expired or the account was deleted.",
  "x-mint": { metadata: { title: "Undelete world" } },
  security: [{ bearerWorldsToken: [] }],
  request: { params: worldIdParam },
  responses: {
    200: {
      description: "Restored World",
      content: {
        "application/json": { schema: WorldResourceSchema },
      },
    },
    403: forbiddenResponse,
    404: {
      description: "Not found",
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
    },
    409: {
      description: "Restore blocked",
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
    },
  },
});
