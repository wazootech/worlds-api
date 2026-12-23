import { respondError } from "@/lib/error-response";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "@/env";
import { authorize, requireAccess, unauthorized } from "@/lib/auth";
import { SCOPE_DATA_READ } from "@/lib/auth";
import { resolveWorldDatabase, getWorldSdk } from "@/lib/world-db";
import { orUnavailable } from "@/lib/fact-store/outages";
import { databaseUnavailable } from "@/lib/fact-store/unavailable";
import { respond } from "@/lib/respond";
import { countWorldUsage } from "@/lib/world-usage";
import { fallbackSearch, logSearchFailure } from "./search/fallback";
import { searchRoute } from "./search/route";

export function registerSearchRoutes(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(searchRoute, async (c) => {
    const env = c.env as unknown as Env;
    const worldId = c.req.param("worldId");
    const auth = await authorize(c.req.raw, env);
    const body = c.req.valid("json");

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
      SCOPE_DATA_READ,
    );
    if (accessErr) return accessErr;
    countWorldUsage(c, worldId, { requests: 1 });

    if (!body.query) {
      return respondError(c, {
        code: "INVALID_ARGUMENT",
        message: "query is required",
      });
    }

    const limit = body.limit;
    // D2: the candidate pool is provider-internal — fetch at least the
    // requested result count and the world's configured recall, then slice
    // to `limit` after ranking.
    const candidateCount = Math.max(limit, ref.topK);
    const client = await getWorldSdk(env, ref, candidateCount);

    try {
      const response = await orUnavailable(env, ref, () =>
        client.search({
          query: body.query,
          minScore: body.minScore ?? ref.minScore,
          ...(body.filter?.include && { include: body.filter.include }),
          ...(body.filter?.exclude && { exclude: body.filter.exclude }),
        }),
      );

      return respond(c, {
        results: (response.results ?? []).slice(0, limit).map((r) => ({
          id: r.id,
          subject: r.subject,
          predicate: r.predicate,
          graph: r.graph,
          content: r.text,
          score: r.score,
          scoreType: r.scoreType ?? "rrf",
        })),
        // Pass through the engine's reported mode (hybrid/semantic/keyword,
        // Phase C, worlds-api#1) instead of hardcoding keyword — the engine
        // reports which search mode actually ran per the hosted search
        // contract D5 (worlds-api#30).
        mode: response.mode ?? "keyword",
      });
    } catch (error) {
      if (databaseUnavailable(error)) throw error;
      logSearchFailure(worldId, body, error);
      return respond(c, {
        results: await fallbackSearch(env, ref, body),
        mode: "fallback",
      });
    }
  });
}
