import { createRoute, z } from "@hono/zod-openapi";
import { ErrorResponseSchema, worldIdParam } from "@/lib/schemas";
import { namespaceParam } from "@/routes/namespace-budget/shared";

const count = (description: string) =>
  z.number().int().nonnegative().openapi({ description });

const UsageCountsSchema = z
  .object({
    requests: count(
      "Calls to the world's data (search, SPARQL, import, export, infer, provenance, reindex) with a key that may make them, whatever the outcome.",
    ),
    sparqlRuns: count("SPARQL queries and updates started."),
    quadsImported: count(
      "Statements and text lines of accepted imports, also when the world already had them. SPARQL updates are not included.",
    ),
    quadsExported: count("Statements returned by exports."),
  })
  .openapi("UsageCounts");

const day = (description: string) =>
  z.string().openapi({ format: "date", example: "2026-12-04", description });

const usageFields = {
  from: day("First UTC day of the window."),
  to: day("Last UTC day of the window."),
  total: UsageCountsSchema,
  days: z
    .array(UsageCountsSchema.extend({ day: day("The UTC day.") }))
    .openapi({
      description: "Oldest day first. Days without usage are left out.",
    }),
};

const WorldUsageSchema = z
  .object({ worldId: z.string(), ...usageFields })
  .openapi("WorldUsage");

const NamespaceUsageSchema = z
  .object({ namespace: z.string(), ...usageFields })
  .openapi("NamespaceUsage");

// The handler checks the dates, after access, so that a refused caller learns
// nothing and the error has the usual shape.
const windowQuery = z.object({
  from: day(
    "First UTC day, YYYY-MM-DD. Defaults to 29 days before `to`.",
  ).optional(),
  to: day(
    "Last UTC day, YYYY-MM-DD. Defaults to today. The window can have at most 400 days.",
  ).optional(),
});

const error = (description: string) => ({
  description,
  content: { "application/json": { schema: ErrorResponseSchema } },
});

const ABOUT =
  "Counts are kept per UTC day for 400 days. They are stored about every 10 seconds, so the newest calls can be missing. A count can be slightly too low, never too high. Don't bill from it.";

export const worldUsageRoute = createRoute({
  method: "get",
  path: "/worlds/{worldId}/usage",
  tags: ["Usage"],
  operationId: "getWorldUsage",
  summary: "Get a world's usage",
  description: `Returns how much a world was used, in total and per day. Needs \`data:read\`. Works for suspended worlds too. ${ABOUT}`,
  "x-mint": { metadata: { title: "Get world usage" } },
  security: [{ bearerWorldsToken: [] }],
  request: { params: worldIdParam, query: windowQuery },
  responses: {
    200: {
      description: "The world's usage",
      content: { "application/json": { schema: WorldUsageSchema } },
    },
    400: error("The window can't be used"),
    401: error("Missing or invalid API key"),
    403: error("The key may not read this world"),
    404: error("World not found"),
  },
});

export const namespaceUsageRoute = createRoute({
  method: "get",
  path: "/admin/namespaces/{namespace}/usage",
  tags: ["Admin"],
  operationId: "getNamespaceUsage",
  summary: "Get a namespace's usage",
  description: `Admin-only. Returns the usage of all worlds of a namespace together, in total and per day. Deleted worlds are included until they are purged. ${ABOUT}`,
  "x-mint": { metadata: { title: "Get namespace usage" } },
  security: [{ bearerWorldsToken: [] }],
  request: { params: namespaceParam, query: windowQuery },
  responses: {
    200: {
      description: "The namespace's usage",
      content: { "application/json": { schema: NamespaceUsageSchema } },
    },
    400: error("The window can't be used"),
    403: error("Admin key required"),
  },
});
