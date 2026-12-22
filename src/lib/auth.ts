import { errorResponse } from "./error-response";
import { getDb } from "./db";
import type { Env } from "@/env";
import { sameSecret, sha256Hex } from "./crypto";

export const SCOPE_DATA_READ = "data:read";
export const SCOPE_DATA_WRITE = "data:write";
/** Manage the namespace embedding credential. Never in the default grant. */
export const SCOPE_EMBEDDINGS_ADMIN = "embeddings:admin";
export const API_KEY_SCOPES = [
  SCOPE_DATA_READ,
  SCOPE_DATA_WRITE,
  SCOPE_EMBEDDINGS_ADMIN,
] as const;
export const API_KEY_EXPIRY_GRACE_MS = 5_000;

export type AuthResult = {
  admin: boolean;
  /** The API key's uid. Absent for the admin key. */
  keyId?: string;
  namespace?: string;
  worldId?: string;
  scopes?: string[];
};

/** storedScopes reads a key's scopes. A value that can't be read grants none. */
export function storedScopes(stored: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(stored ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((scope) => typeof scope === "string")
      : [];
  } catch {
    return [];
  }
}

export function unauthorized(): Response {
  return errorResponse({
    code: "UNAUTHORIZED",
    message: "Missing or invalid API key",
  });
}

export function forbidden(message: string): Response {
  return errorResponse({ code: "FORBIDDEN", message });
}

// John: I'm keeping this function around to keep changes to a minimal when resolving this issue:
// https://github.com/wazootech/worlds-api/issues/178
// If we somehow we want to minimize functions to maintain, delete this and use forbidden() instead
export function forbiddenScope(scope: string): Response {
  return forbidden(`This API key does not have the '${scope}' scope`);
}

export function hasScope(auth: AuthResult, scope: string): boolean {
  if (auth.admin) return true;
  return Boolean(auth.scopes?.includes(scope));
}

/** localAccess is a capability that cannot be supplied by a Worker binding. */
export const localAccess = Symbol("local access");

/** AuthEnv carries the optional capability set by the local entry point. */
export type AuthEnv = Env & { [localAccess]?: true };

export async function authorize(
  request: Request,
  env: AuthEnv,
): Promise<AuthResult> {
  const header = request.headers.get("Authorization");

  if (header === null && env[localAccess]) {
    return {
      admin: false,
      namespace: "local",
      scopes: [SCOPE_DATA_READ, SCOPE_DATA_WRITE],
    };
  }

  if (!header?.startsWith("Bearer ")) {
    return { admin: false };
  }

  const token = header.slice("Bearer ".length).trim();

  const adminKey = env.WORLDS_API_ADMIN_KEY;
  if (adminKey && (await sameSecret(token, adminKey))) {
    return { admin: true };
  }

  const db = getDb(env);
  const hash = await sha256Hex(token);

  try {
    const stmt = db
      .prepare(
        "SELECT uid, namespace, world_id, scopes FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL AND julianday(expires_at) > julianday(?)",
      )
      .bind(hash, new Date(Date.now() - API_KEY_EXPIRY_GRACE_MS).toISOString());
    const rs = await stmt.all<{
      uid: string;
      namespace: string;
      world_id: string | null;
      scopes: string | null;
    }>();

    if (rs.results.length === 0) {
      return { admin: false };
    }

    const row = rs.results[0];
    const namespace = row.namespace;
    const worldId = row.world_id;

    return {
      admin: false,
      keyId: row.uid,
      namespace,
      worldId: worldId ?? undefined,
      scopes: storedScopes(row.scopes),
    };
  } catch {
    return { admin: false };
  }
}

export function requireAccess(
  auth: AuthResult,
  namespace: string,
  worldId?: string,
  requiredScope?: string,
): Response | null {
  if (auth.admin) return null;

  if (worldId === "") return unauthorized();

  if (!auth.namespace) {
    return unauthorized();
  }

  if (auth.namespace !== namespace) {
    return forbidden("This API key belongs to a different namespace");
  }

  if (worldId && auth.worldId && auth.worldId !== worldId) {
    return forbidden("This API key is scoped to a different world");
  }

  if (requiredScope && !auth.scopes?.includes(requiredScope)) {
    return forbiddenScope(requiredScope);
  }

  return null;
}
