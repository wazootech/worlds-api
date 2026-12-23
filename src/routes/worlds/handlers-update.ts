import { respondError } from "@/lib/error-response";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "@/env";
import { execute, getDb, now, queryOne } from "@/lib/db";
import { authorize, SCOPE_DATA_WRITE } from "@/lib/auth";
import { raiseVersion } from "@/lib/fact-store/raise-version";
import { clearSdkCacheForWorld } from "@/lib/world-db";
import { setInferenceSetting } from "@/lib/inference";
import { setProvenanceSetting } from "@/lib/provenance";
import { setShaclSetting } from "@/lib/shacl";
import { EMBEDDING_STATUS_REASONS } from "@/lib/embeddings/catalog";
import { getCredentialForModel, setWorldState } from "@/lib/embeddings/store";
import { respond } from "@/lib/respond";
import { updateRoute } from "./routes-write";
import {
  loadWorldResource,
  requireWorldAccess,
  resolveWorldRow,
  type WorldRow,
} from "./shared";

export function registerUpdateWorld(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(updateRoute, async (c) => {
    const env = c.env as unknown as Env;
    const worldId = c.req.param("worldId");
    const auth = await authorize(c.req.raw, env);
    const body = c.req.valid("json");
    const db = getDb(env);

    const row = await resolveWorldRow(db, worldId);
    if (!row) {
      return respondError(c, { code: "NOT_FOUND", message: "World not found" });
    }
    const worldAccess = requireWorldAccess(
      auth,
      row,
      worldId,
      SCOPE_DATA_WRITE,
    );
    if (worldAccess) return worldAccess;

    const setClauses: string[] = [];
    const setArgs: (string | number)[] = [];

    if (body.displayName) {
      setClauses.push("display_name = ?");
      setArgs.push(body.displayName);
    }
    const modelChanged =
      body.embeddingModel !== undefined &&
      body.embeddingModel !== row.embedding_model;
    if (modelChanged) {
      // A model change is a state transition, not just a column write: it
      // needs a usable credential and leaves the world stale (design 4.1).
      const credential = await getCredentialForModel(
        env,
        row.namespace,
        body.embeddingModel!,
      );
      if (!credential || credential.status !== "active") {
        return respondError(c, {
          code: "EMBEDDING_CREDENTIAL_REQUIRED",
          message:
            "Set an active embedding credential for the namespace before choosing an embedding model",
        });
      }
      setClauses.push("embedding_model = ?");
      setArgs.push(body.embeddingModel!);
    }
    if (body.chunkSize !== undefined) {
      setClauses.push("chunk_size = ?");
      setArgs.push(body.chunkSize);
    }
    if (body.topK !== undefined) {
      setClauses.push("top_k = ?");
      setArgs.push(body.topK);
    }
    if (body.minScore !== undefined) {
      setClauses.push("min_score = ?");
      setArgs.push(body.minScore);
    }

    if (
      setClauses.length === 0 &&
      body.inference === undefined &&
      body.provenance === undefined &&
      body.shacl === undefined
    ) {
      return respondError(c, {
        code: "INVALID_ARGUMENT",
        message: "At least one field to update is required",
      });
    }

    setClauses.push("update_time = ?");
    setArgs.push(now(), worldId);

    // Not a world that was deleted meanwhile: its name may be erased already.
    const { rowsAffected } = await execute(
      db,
      `UPDATE worlds SET ${setClauses.join(", ")} WHERE world_id = ? AND state != 'deleted'`,
      setArgs,
    );
    if (rowsAffected === 0) {
      return respondError(c, { code: "NOT_FOUND", message: "World not found" });
    }
    if (body.inference !== undefined) {
      await setInferenceSetting(env, worldId, body.inference);
    }
    if (body.provenance !== undefined) {
      await setProvenanceSetting(env, worldId, body.provenance);
    }
    if (body.shacl !== undefined) {
      await setShaclSetting(env, worldId, body.shacl);
    }

    if (modelChanged) {
      // Search stays keyword-only until an explicit reindex rebuilds vectors
      // with the new model.
      await setWorldState(env, worldId, "stale", body.embeddingModel!, {
        staleReason: EMBEDDING_STATUS_REASONS.MODEL_CHANGED,
      });
    }

    const updated = await queryOne<WorldRow>(
      db,
      "SELECT * FROM worlds WHERE world_id = ?",
      [worldId],
    );
    await raiseVersion(env, row);
    clearSdkCacheForWorld(worldId);
    return respond(c, await loadWorldResource(env, updated!));
  });
}
