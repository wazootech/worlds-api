import { respondError } from "@/lib/error-response";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "@/env";
import { newWorldId } from "@/lib/db";
import {
  authorize,
  forbidden,
  requireAccess,
  SCOPE_DATA_WRITE,
  unauthorized,
} from "@/lib/auth";
import { provisionWorld } from "@/lib/d1-provision";
import { clampInference, setInferenceSetting } from "@/lib/inference";
import { NEW_WORLD_PROVENANCE, setProvenanceSetting } from "@/lib/provenance";
import { setShaclSetting } from "@/lib/shacl";
import { getCredentialForModel } from "@/lib/embeddings/store";
import { respond } from "@/lib/respond";
import { createRouteDef } from "./routes-write";
import { statusFor, worldResource, type WorldRow } from "./shared";

export function registerCreateWorld(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(createRouteDef, async (c) => {
    const env = c.env as unknown as Env;
    const auth = await authorize(c.req.raw, env);
    const body = c.req.valid("json");

    const namespace = auth.namespace;
    if (!namespace) {
      if (!auth.admin) return unauthorized();
      return respondError(c, {
        code: "INVALID_ARGUMENT",
        message: "A namespace-scoped API key is required to create a world",
      });
    }
    // Namespace-level route: a world-scoped key is limited to one world.
    if (!auth.admin && auth.worldId) {
      return forbidden(
        "A namespace-scoped API key is required to create a world",
      );
    }
    const accessError = requireAccess(
      auth,
      namespace,
      undefined,
      SCOPE_DATA_WRITE,
    );
    if (accessError) return accessError;

    // Same rule as PATCH: choosing a model needs a usable credential.
    if (body.embeddingModel !== undefined) {
      const credential = await getCredentialForModel(
        env,
        namespace,
        body.embeddingModel,
      );
      if (!credential || credential.status !== "active") {
        return respondError(c, {
          code: "EMBEDDING_CREDENTIAL_REQUIRED",
          message:
            "Set an active embedding credential for the namespace before choosing an embedding model",
        });
      }
    }

    const worldId = newWorldId();
    const provenance = body.provenance ?? NEW_WORLD_PROVENANCE;

    const metadata = await provisionWorld(env, worldId, namespace, {
      displayName: body.displayName,
      embeddingModel: body.embeddingModel,
      chunkSize: body.chunkSize,
      topK: body.topK,
      minScore: body.minScore,
    });
    if (!metadata) {
      return forbidden("The account was deleted, so it can't have new worlds");
    }
    if (body.inference) {
      await setInferenceSetting(env, worldId, body.inference);
    }
    if (provenance) {
      await setProvenanceSetting(env, worldId, true);
    }
    if (body.shacl === false) {
      await setShaclSetting(env, worldId, false);
    }

    return respond(
      c,
      worldResource(
        metadata as WorldRow,
        await statusFor(env, metadata as WorldRow),
        {
          inference: body.inference && clampInference(body.inference),
          provenance,
          shacl: body.shacl ?? true,
        },
      ),
      201,
    );
  });
}
