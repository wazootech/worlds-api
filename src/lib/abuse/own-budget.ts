import type { Env } from "@/env";
import { sameSecret } from "@/lib/crypto";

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
