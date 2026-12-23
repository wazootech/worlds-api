import { createRoute, z } from "@hono/zod-openapi";
import { ErrorResponseSchema } from "@/lib/schemas";
import {
  forbiddenResponse,
  namespaceParam,
} from "@/routes/namespace-budget/shared";

const bytes = (description: string) =>
  z.number().int().nonnegative().openapi({ description });

const NamespaceStorageLimitSchema = z
  .object({
    namespace: z.string(),
    worldBytes: bytes(
      "Bytes each world may store, set for this namespace. Null when it uses the default.",
    ).nullable(),
    defaultWorldBytes: bytes("The deployment's default for each world."),
    effectiveWorldBytes: bytes(
      "Bytes each world may store now: the namespace's own limit, else the default.",
    ),
    totalBytes: bytes(
      "Bytes all worlds of the namespace may store together, set for this namespace. Null when it is ten times the limit of one world.",
    ).nullable(),
    namespaceBytes: bytes(
      "Bytes all worlds of the namespace may store together now, deleted ones included until they are purged.",
    ),
    storedBytes: bytes(
      "Estimated bytes its worlds store now, index entries included. Deletes and repeated imports show once a limit is reached, so it can be too high. Worlds not written since the limit exists are left out.",
    ),
  })
  .openapi("NamespaceStorageLimit");

const newLimit = (description: string) =>
  z
    .number()
    .int()
    .min(1)
    .max(10_000_000_000)
    .nullable()
    .optional()
    .openapi({ description });

const SetNamespaceStorageLimitSchema = z
  .object({
    worldBytes: newLimit(
      "Bytes each world may store. Null goes back to the default; leave it out to keep it. A short fact takes about 2,400 bytes.",
    ),
    totalBytes: newLimit(
      "Bytes all worlds of the namespace may store together, deleted ones included until they are purged. Null goes back to ten times the limit of one world; leave it out to keep it.",
    ),
    keepTotal: z.boolean().optional().openapi({
      description:
        "Set totalBytes only if no total was ever chosen for the namespace. A chosen null counts, so it stays too.",
    }),
  })
  .refine(
    ({ worldBytes, totalBytes }) =>
      worldBytes !== undefined || totalBytes !== undefined,
    "Send worldBytes, totalBytes or both.",
  )
  .openapi("SetNamespaceStorageLimitRequest");

const path = "/admin/namespaces/{namespace}/storage-limit";
const limitResponses = {
  200: {
    description: "The namespace's limit and what it stores",
    content: { "application/json": { schema: NamespaceStorageLimitSchema } },
  },
  403: forbiddenResponse,
};

export const getStorageLimitRoute = createRoute({
  method: "get",
  path,
  tags: ["Admin"],
  operationId: "getNamespaceStorageLimit",
  summary: "Get a namespace's storage limit",
  description:
    "Admin-only. Returns how many bytes the namespace's worlds may store and store now.",
  "x-mint": { metadata: { title: "Get namespace storage limit" } },
  security: [{ bearerWorldsToken: [] }],
  request: { params: namespaceParam },
  responses: limitResponses,
});

export const setStorageLimitRoute = createRoute({
  method: "put",
  path,
  tags: ["Admin"],
  operationId: "setNamespaceStorageLimit",
  summary: "Set a namespace's storage limit",
  description:
    "Admin-only. Sets how many bytes each world of the namespace, and all of them together, may store, for a plan with another limit than the default. Applies to the next write. Writes over it are refused with 413 and reason STORAGE_LIMIT_EXCEEDED; reads, exports and deletes are not.",
  "x-mint": { metadata: { title: "Set namespace storage limit" } },
  security: [{ bearerWorldsToken: [] }],
  request: {
    params: namespaceParam,
    body: {
      required: true,
      content: {
        "application/json": { schema: SetNamespaceStorageLimitSchema },
      },
    },
  },
  responses: {
    ...limitResponses,
    400: {
      description: "No limit was sent, or one is not in range.",
      content: { "application/json": { schema: ErrorResponseSchema } },
    },
  },
});
