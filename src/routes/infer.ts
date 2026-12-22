import { respondError } from "@/lib/error-response";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { backfillInference } from "@wazootech/worlds-cloudflare";
import type { Env } from "@/env";
import { authorize, requireAccess, unauthorized } from "@/lib/auth";
import { SCOPE_DATA_WRITE } from "@/lib/auth";
import { withInferenceLimits } from "@/lib/inference";
import {
  inferenceFailureResponse,
  isInferenceSizeGuard,
} from "@/lib/inference-failure";
import { resolveWorldDatabase } from "@/lib/world-db";
import { respond } from "@/lib/respond";
import { meterDatabase, writeBudgetRefusal } from "@/lib/write-budget";
import {
  isStorageLimitError,
  limitedDatabase,
  storageLimitResponse,
  storageRefusal,
} from "@/lib/world-storage";
import { countWorldUsage } from "@/lib/world-usage";
import { inferRoute } from "./infer/route";

export function registerInferRoutes(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(inferRoute, async (c) => {
    const env = c.env as unknown as Env;
    const worldId = c.req.param("worldId");
    const auth = await authorize(c.req.raw, env);
    if (!auth.admin && !auth.namespace) return unauthorized();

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

    if (!ref.inference?.enabled) {
      return respondError(c, {
        code: "INFERENCE_NOT_ENABLED",
        message:
          "Enable inference on this world (PATCH /worlds/{worldId}) before back-filling it",
      });
    }

    const refusal = await writeBudgetRefusal(env, ref.namespace);
    if (refusal) {
      return respondError(c, refusal.error);
    }
    const full = await storageRefusal(env, ref);
    if (full) return respondError(c, full);

    try {
      const report = await backfillInference({
        // Metered so back-fill rows count toward the namespace write budget.
        database: meterDatabase(limitedDatabase(env, ref), ref.namespace),
        worldId,
        inference: withInferenceLimits(ref.inference),
      });
      return respond(c, {
        ok: true as const,
        assertedQuads: report.assertedQuads,
        derivedWritten: report.derivedWritten,
        derivedRemoved: report.derivedRemoved,
        inconsistencyCount: report.inconsistencies.length,
      });
    } catch (error) {
      if (isStorageLimitError(error)) return storageLimitResponse(c);
      const message = error instanceof Error ? error.message : String(error);
      if (isInferenceSizeGuard(error)) {
        return inferenceFailureResponse(c, error);
      }
      if (/quads\.derived|missing column derived/.test(message)) {
        return respondError(c, { code: "INFERENCE_UNAVAILABLE", message });
      }
      return respondError(c, { code: "INTERNAL", message });
    }
  });
}
