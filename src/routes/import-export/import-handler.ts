import { respondError } from "@/lib/error-response";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "@/env";
import {
  authorize,
  requireAccess,
  SCOPE_DATA_WRITE,
  unauthorized,
} from "@/lib/auth";
import { maxImportQuads, maxImportBytes } from "@/lib/abuse";
import { restartWindowedPass } from "@/lib/embeddings/store";
import { writeProvenance } from "@/lib/provenance";
import { getWorldSdk, resolveWorldDatabase } from "@/lib/world-db";
import { storageRefusal } from "@/lib/world-storage";
import { countWorldUsage } from "@/lib/world-usage";
import { writeBudgetRefusal } from "@/lib/write-budget";
import { RDF_IMPORT_CONTENT_TYPES } from "./constants";
import { LABELLED_FORMATS } from "./document-nodes";
import { importJsonQuads, importTextChunks } from "./import-branches";
import { importRdf, unsupportedContentType } from "./import-rdf";
import { importRoute } from "./import-route";

export function registerImport(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(importRoute, async (c) => {
    const env = c.env as unknown as Env;
    const worldId = c.req.param("worldId");
    const auth = await authorize(c.req.raw, env);
    const body = c.req.valid("json");

    if (!auth.admin && !auth.namespace) return unauthorized();

    const bytesCap = maxImportBytes(env);
    const declaredLength = Number(c.req.header("content-length") ?? "0");
    if (declaredLength > bytesCap || body.data.length > bytesCap) {
      return respondError(c, {
        code: "PAYLOAD_TOO_LARGE",
        message: `Import payload exceeds the ${bytesCap} byte limit`,
      });
    }

    const ref = await resolveWorldDatabase(env, worldId);
    if (!ref) {
      return respondError(c, {
        code: "NOT_FOUND",
        message: "World database not found",
      });
    }

    const accessErr = requireAccess(
      auth,
      ref.namespace,
      worldId,
      SCOPE_DATA_WRITE,
    );
    if (accessErr) return accessErr;
    countWorldUsage(c, worldId, { requests: 1 });
    const contentType = body.contentType ?? "text/turtle";

    if (!body.data) {
      return respondError(c, {
        code: "INVALID_ARGUMENT",
        message: "data field is required",
      });
    }

    const mediaType = contentType.split(";")[0].trim().toLowerCase();
    if (body.document && !LABELLED_FORMATS.includes(mediaType)) {
      return respondError(c, {
        code: "INVALID_ARGUMENT",
        message: `document needs a contentType of ${LABELLED_FORMATS.join(" or ")}, not ${contentType}`,
      });
    }

    const refusal = await writeBudgetRefusal(env, ref.namespace);
    if (refusal) {
      return respondError(c, refusal.error);
    }
    const full = await storageRefusal(env, ref);
    if (full) return respondError(c, full);

    // Chunks this import cannot embed must not be hidden by a running
    // windowed reindex that would later record `ready` (worlds-api#127).
    await restartWindowedPass(env, worldId).catch(() => {});
    const client = await getWorldSdk(env, ref);

    const quadsCap = maxImportQuads(env);
    const provenance = writeProvenance(ref, auth, body.source);

    if (contentType === "application/json") {
      return importJsonQuads(c, client, body.data, quadsCap, provenance);
    }
    if (
      contentType === "text/plain" ||
      contentType === "application/x-ndjson"
    ) {
      return importTextChunks(c, client, body.data, quadsCap, provenance);
    }
    if ((RDF_IMPORT_CONTENT_TYPES as readonly string[]).includes(mediaType)) {
      const { data, document } = body;
      const about = { provenance, document };
      return importRdf(c, client, data, mediaType, quadsCap, about);
    }
    return unsupportedContentType(c, contentType);
  });
}
