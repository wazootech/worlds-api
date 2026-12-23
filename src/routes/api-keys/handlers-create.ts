import { respondError } from "@/lib/error-response";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "@/env";
import { ACCOUNT_EXISTS, execute, getDb, now, uid } from "@/lib/db";
import { createToken, sha256Hex } from "@/lib/crypto";
import { authorize, SCOPE_DATA_READ, SCOPE_DATA_WRITE } from "@/lib/auth";
import { respond } from "@/lib/respond";
import { MAX_API_KEY_TTL_SECONDS } from "@/lib/schemas";
import { createApiKeyRoute } from "./routes";

const DEFAULT_API_KEY_SCOPES = [SCOPE_DATA_READ, SCOPE_DATA_WRITE] as const;

export function registerCreateApiKey(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(createApiKeyRoute, async (c) => {
    const env = c.env as unknown as Env;
    const auth = await authorize(c.req.raw, env);

    if (!auth.admin) {
      return respondError(c, {
        code: "FORBIDDEN",
        message: "Only admin keys can manage API keys",
      });
    }

    const body = c.req.valid("json");

    if (!body.namespace) {
      return respondError(c, {
        code: "INVALID_ARGUMENT",
        message: "namespace is required",
      });
    }

    const db = getDb(env);
    const token = createToken("wzw");
    const hash = await sha256Hex(token);
    const keyUid = uid();
    const ts = now();
    const ttlSeconds = body.ttlSeconds ?? MAX_API_KEY_TTL_SECONDS;
    const expiresAt = new Date(
      Date.parse(ts) + ttlSeconds * 1000,
    ).toISOString();

    const { rowsAffected } = await execute(
      db,
      `INSERT INTO api_keys (uid, key_hash, name, namespace, world_id, scopes, create_time, expires_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${ACCOUNT_EXISTS}`,
      [
        keyUid,
        hash,
        body.name ?? "",
        body.namespace,
        body.worldId ?? null,
        JSON.stringify(body.scopes ?? DEFAULT_API_KEY_SCOPES),
        ts,
        expiresAt,
        body.namespace,
      ],
    );
    if (rowsAffected === 0) {
      return respondError(c, {
        code: "FORBIDDEN",
        message: "The account was deleted, so it can't have a key",
      });
    }

    return respond(
      c,
      {
        uid: keyUid,
        token,
        name: body.name ?? "",
        namespace: body.namespace,
        worldId: body.worldId ?? null,
        createTime: ts,
        expiresAt,
      },
      201,
    );
  });
}
