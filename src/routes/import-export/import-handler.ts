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
import { writeProvenance } from "@/lib/provenance";
import { getWorldSdk, resolveWorldDatabase } from "@/lib/world-db";
import { storageRefusal } from "@/lib/world-storage";
import { finishWithoutClient } from "@/routes/sparql/execute";
import { countWorldUsage } from "@/lib/world-usage";
import { worldWriteRefusal } from "@/lib/write-budget";
import { RDF_IMPORT_CONTENT_TYPES } from "./constants";
import { LABELLED_FORMATS } from "./document-nodes";
import { importJsonQuads, type WorldSdk } from "./import-branches";
import { importRdf, unsupportedContentType } from "./import-rdf";
import { importRoute } from "./import-route";
import { importTextChunks } from "./import-text";
import { importWithVectors } from "./import-vectors";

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

    if (body.vectors && mediaType !== "application/n-quads") {
      return respondError(c, {
        code: "INVALID_ARGUMENT",
        message: `vectors needs a contentType of application/n-quads, not ${contentType}`,
      });
    }

    const refusal = await worldWriteRefusal(env, ref);
    if (refusal) {
      return respondError(c, refusal.error);
    }
    const full = await storageRefusal(env, ref);
    if (full) return respondError(c, full);

    const quadsCap = maxImportQuads(env);
    const provenance = writeProvenance(ref, auth, body.source);
    const { data, document } = body;
    const rdf = (client: WorldSdk) =>
      importRdf(c, client, data, mediaType, quadsCap, { provenance, document });
    const write = async () => {
      if (body.vectors) return importWithVectors(c, env, ref, data, rdf);
      const client = await getWorldSdk(env, ref);

      if (contentType === "application/json") {
        return importJsonQuads(c, client, body.data, quadsCap, provenance);
      }
      if (
        contentType === "text/plain" ||
        contentType === "application/x-ndjson"
      ) {
        return importTextChunks(c, client, data, quadsCap, {
          env,
          ref,
          provenance,
        });
      }
      if ((RDF_IMPORT_CONTENT_TYPES as readonly string[]).includes(mediaType)) {
        return rdf(client);
      }
      return unsupportedContentType(c, contentType);
    };
    // Stopping after the facts are stored would skip the check of their vectors.
    const response = write();
    finishWithoutClient(c, response);
    return response;
  });
}
