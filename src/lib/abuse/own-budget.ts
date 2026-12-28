import type { Context } from "hono";
import type { Env } from "@/env";
import { sameSecret } from "@/lib/crypto";
import { getDb } from "@/lib/db";

/**
 * CONNECTIONS matches the path of every call for a namespace's connections, and
 * captures the namespace: one path segment, so it can't be empty or hold a "/".
 *
 * Matches, with the namespace "u1":
 * - /admin/namespaces/u1/connections
 * - /admin/namespaces/u1/connections/con_1/activate
 *
 * Doesn't match:
 * - /admin/namespaces/u1/connections-x (another word)
 * - /admin/namespaces//connections (no namespace)
 * - /admin/namespaces/u1/worlds/connections (not right after the namespace)
 * - /v1/admin/namespaces/u1/connections (doesn't start with /admin)
 */
const CONNECTIONS = /^\/admin\/namespaces\/([^/]+)\/connections(\/|$)/;

/** API_KEYS matches /api-keys, and /api-keys/{keyId}, whose ID it captures. */
const API_KEYS = /^\/api-keys(?:\/([^/]+))?$/;

/**
 * keysNamespace returns the namespace whose keys a call creates, lists or
 * revokes. A call that doesn't say one, or is for an unknown key, has none.
 */
async function keysNamespace(
  c: Context<{ Bindings: Env }>,
  keyId: string | undefined,
): Promise<string | undefined> {
  try {
    if (keyId) {
      const key = await getDb(c.env)
        .prepare("SELECT namespace FROM api_keys WHERE uid = ?")
        .bind(keyId)
        .first<{ namespace: string }>();
      return key?.namespace;
    }
    if (c.req.method !== "POST") return c.req.query("namespace");
    // Hono keeps the body, so the route can read it again.
    const { namespace } = await c.req.json<{ namespace?: unknown }>();
    return typeof namespace === "string" ? namespace : undefined;
  } catch {
    // The route answers what is wrong with the body, or with the database.
    return undefined;
  }
}

/**
 * ownBudget returns what to add to a key's name in the rate limit when a call
 * has a budget apart from the key's other requests. The platform sends the
 * requests of all users with one key, which also creates worlds.
 */
export async function ownBudget(
  c: Context<{ Bindings: Env }>,
  path: string,
  token: string,
): Promise<string> {
  // The platform asks this for each list of worlds that it shows.
  if (path.endsWith("/deleted-worlds")) return ":deleted-worlds";
  const connections = CONNECTIONS.exec(path);
  const keys = API_KEYS.exec(path);
  if (!connections && !keys) return "";
  // A key of a user has no other budget here, as it can't make these calls.
  const admin = c.env.WORLDS_API_ADMIN_KEY;
  if (!admin || !(await sameSecret(token, admin))) return "";
  // It asks again every few seconds while a user connects an account, so each
  // user has a budget.
  if (connections) return `:connections:${connections[1]}`;
  // It creates and revokes a key each time an agent asks a world something. So
  // each user has a budget for that too, and can't use up that of the others.
  const namespace = await keysNamespace(c, keys?.[1]);
  return namespace ? `:api-keys:${namespace}` : "";
}
