import { respondError } from "@/lib/error-response";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "@/env";
import { execute, getDb, now } from "@/lib/db";
import { authorize } from "@/lib/auth";
import { forgetNamespace } from "@/lib/connections/remove";
import { clearSdkCache } from "@/lib/world-db";
import { runPurgeSweep } from "@/lib/purge";
import { revokeNamespaceCredentials } from "@/lib/embeddings/store";
import { respond } from "@/lib/respond";
import { withSchema } from "@/lib/schema-recovery";
import { namespaceDeleteRoute, purgeRoute } from "./routes-admin";
import { GRACE_MS } from "./shared";
import { cleanupNamespaceVectors } from "./vector-cleanup";

export function registerNamespaceDelete(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(namespaceDeleteRoute, async (c) => {
    const env = c.env as unknown as Env;
    const auth = await authorize(c.req.raw, env);
    if (!auth.admin) {
      return respondError(c, {
        code: "FORBIDDEN",
        message: "Admin key required",
      });
    }

    const namespace = c.req.param("namespace");
    const db = getDb(env);
    const ts = now();
    const expireTs = new Date(Date.now() + GRACE_MS).toISOString();

    // Mark every non-purged world for the namespace deleted, reusing the same
    // 30-day grace window and purge sweep as per-world deletion. From the same
    // moment, no request can create or restore a world there.
    const markDeleted = () =>
      db.batch([
        db
          .prepare(
            "INSERT OR IGNORE INTO deleted_namespaces (namespace) VALUES (?)",
          )
          .bind(namespace),
        db
          .prepare(
            "UPDATE worlds SET state = 'deleted', delete_time = ?, expire_time = ?, purge_status = 'pending', update_time = ? WHERE namespace = ? AND state != 'deleted' AND purge_status != 'purged'",
          )
          .bind(ts, expireTs, ts, namespace),
      ]);
    const [, worldResult] = await withSchema(db, markDeleted);

    // Revoke every data-plane key for the namespace so credentials stop
    // working immediately even before the grace period elapses.
    const keyResult = await execute(
      db,
      "UPDATE api_keys SET revoked_at = ? WHERE namespace = ? AND revoked_at IS NULL",
      [ts, namespace],
    );

    // The namespace's vectors go with it (design section 7, deletion): their
    // Vectorize metadata carries chunk text. Done before the credential is
    // revoked and gated on the Vectorize binding, not on an embedder. The
    // D1 chunk rows are what identify the ids, so a failed or partial run
    // is reported (never silent), leaves those rows, and is retried by
    // calling this endpoint again or by the purge sweep.
    const vectorCleanup = await cleanupNamespaceVectors(env, namespace);

    // The namespace's embedding credential dies with the namespace; its
    // worlds are marked stale so a restore cannot make removed vectors live.
    await revokeNamespaceCredentials(env, namespace);

    // The write-budget rows die with the namespace too (worlds-api#154 note,
    // 2026-10-27): the override row and the per-day usage counters would
    // otherwise outlive the account as orphaned rows.
    await execute(
      db,
      "DELETE FROM namespace_write_budget WHERE namespace = ?",
      [namespace],
    );
    await execute(db, "DELETE FROM namespace_write_usage WHERE namespace = ?", [
      namespace,
    ]);
    // The same goes for its worlds' usage counters. `worlds` keeps every row, so
    // this also finds worlds that were deleted earlier.
    await execute(
      db,
      "DELETE FROM world_usage WHERE world_id IN (SELECT world_id FROM worlds WHERE namespace = ?)",
      [namespace],
    );

    // After the vectors, because those need the keys. Nothing changes in the
    // user's Cloudflare account.
    await withSchema(db, () => forgetNamespace(env, namespace));

    // Invalidate all cached SDKs since multiple worlds may have been affected.
    clearSdkCache();

    return respond(c, {
      deletedWorlds: worldResult.meta.changes,
      revokedKeys: keyResult.rowsAffected,
      ...(vectorCleanup && { vectorCleanup }),
    });
  });
}

export function registerPurge(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(purgeRoute, async (c) => {
    const env = c.env as unknown as Env;
    const auth = await authorize(c.req.raw, env);
    if (!auth.admin) {
      return respondError(c, {
        code: "FORBIDDEN",
        message: "Admin key required",
      });
    }
    const result = await runPurgeSweep(env);
    return respond(c, result);
  });
}
