import type { Env } from "@/env";
import { sameSecret } from "@/lib/crypto";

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

/**
 * ownBudget returns what to add to a key's name in the rate limit when a path
 * has a budget apart from the key's other requests. The platform sends the
 * requests of all users with one key, which also creates worlds and their keys.
 */
export async function ownBudget(
  path: string,
  token: string,
  env: Env,
): Promise<string> {
  // The platform asks this for each list of worlds that it shows.
  if (path.endsWith("/deleted-worlds")) return ":deleted-worlds";
  // It asks again every few seconds while a user connects an account, so each
  // user has a budget. A key of a user has none here, as it can't connect.
  const [, namespace] = CONNECTIONS.exec(path) ?? [];
  const admin = env.WORLDS_API_ADMIN_KEY;
  return namespace && admin && (await sameSecret(token, admin))
    ? `:connections:${namespace}`
    : "";
}
