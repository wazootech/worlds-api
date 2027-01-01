import { registerMcpChanges } from "./routes/mcp/handler";
import { OpenAPIHono } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import type { Env } from "./env";
import { isOriginAllowed } from "./lib/abuse";
import {
  flushUsageMiddleware,
  onAppError,
  onNotFound,
  schemaInitMiddleware,
} from "./lib/app-middleware";
import { bodyLimitMiddleware } from "./lib/abuse/body-limit-middleware";
import { rateLimitMiddleware } from "./lib/abuse/rate-limit-middleware";
import { withinRequest } from "./lib/connector/memory";
import { validationHook } from "./lib/validation-hook";
import { registerHealthRoutes } from "./routes/health";
import { registerWorldsRoutes } from "./routes/worlds";
import { registerImportExportRoutes } from "./routes/import-export";
import { registerSearchRoutes } from "./routes/search";
import { registerSparqlRoutes } from "./routes/sparql";
import { registerApiKeysRoutes } from "./routes/api-keys";
import { registerEmbeddingRoutes } from "./routes/embeddings";
import { registerReindexRoutes } from "./routes/reindex";
import { registerInferRoutes } from "./routes/infer";
import { registerProvenanceRoutes } from "./routes/provenance";
import { registerNamespaceBudgetRoutes } from "./routes/namespace-budget";
import { registerConnectionRoutes } from "./routes/connections";
import { registerNamespaceStorageRoutes } from "./routes/namespace-storage";
import { registerDatabaseSizeRoute } from "./routes/database-size";
import { registerDeletedWorldsRoute } from "./routes/deleted-worlds";
import { registerUsageRoutes } from "./routes/usage";
import { TRUNCATED_HEADER } from "./routes/sparql/helpers";
import { SparqlUpdateResponseSchema } from "./lib/shacl-warnings";

const app = new OpenAPIHono<{ Bindings: Env }>({
  defaultHook: validationHook,
});

// CORS is origin-restricted (default: console origins + preview workers),
// never "*". Requests without an Origin header are unaffected.
app.use(
  "*",
  cors({
    origin: (origin, c) =>
      isOriginAllowed(origin, c.env as unknown as Env) ? origin : null,
    // A browser hides other response headers from the page.
    exposeHeaders: [TRUNCATED_HEADER],
  }),
);

// First, because the rate limit reads the body of some calls.
app.use("*", bodyLimitMiddleware);

app.use("*", rateLimitMiddleware);

app.openAPIRegistry.registerComponent("securitySchemes", "bearerWorldsToken", {
  type: "http",
  scheme: "bearer",
  bearerFormat: "wzw",
  description: "Worlds API data-plane token.",
});

// The SPARQL route's 200 stays untyped; this documents what an update answers.
app.openAPIRegistry.register(
  "SparqlUpdateResponse",
  SparqlUpdateResponseSchema,
);

app.onError(onAppError);

app.notFound(onNotFound);

app.use("*", schemaInitMiddleware);

app.use("*", flushUsageMiddleware);

app.use("*", (_, next) => withinRequest(next));

registerHealthRoutes(app);
registerWorldsRoutes(app);
registerImportExportRoutes(app);
registerSearchRoutes(app);
registerSparqlRoutes(app);
registerMcpChanges(app);
registerApiKeysRoutes(app);
registerReindexRoutes(app);
registerInferRoutes(app);
registerProvenanceRoutes(app);
registerNamespaceBudgetRoutes(app);
registerNamespaceStorageRoutes(app);
registerConnectionRoutes(app);
registerDatabaseSizeRoute(app);
registerDeletedWorldsRoute(app);
registerUsageRoutes(app);
registerEmbeddingRoutes(app);

/**
 * openApiDocOptions is the OpenAPI document configuration. It is the single
 * source of truth for the served spec (GET /openapi.json) and the committed
 * snapshot in openapi/openapi.json, so the two cannot drift apart.
 */
export const openApiDocOptions = {
  openapi: "3.0.0",
  info: {
    title: "Worlds API",
    version: "0.1.0",
    description:
      "Data-plane API for Wazoo Worlds — search, SPARQL, import, export, and World lifecycle.",
  },
  servers: [{ url: "https://data.wazoo.dev", description: "Worlds API" }],
  security: [{ bearerWorldsToken: [] }],
};

app.doc("/openapi.json", openApiDocOptions);

export default app;
