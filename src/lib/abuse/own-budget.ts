import type { Context } from "hono";
import type { Env } from "@/env";
import { sameSecret } from "@/lib/crypto";
import { getDb } from "@/lib/db";

/** OwnBudget is one user's part of what the platform's key may send. */
export interface OwnBudget {
  /** What the calls are for. Each user has a budget for each of these. */
  kind: "api-keys" | "connections" | "deleted-worlds" | "worlds";
  /** The user's namespace. */
  owner: string;
}

/** Found is a budget whose owner may be unknown, or "unlimited" for no limit. */
type Found = { kind: OwnBudget["kind"]; owner?: string } | "unlimited";

/**
 * NAMESPACE matches the calls that name a namespace in their path, and captures
 * it and the word after it. NAMESPACE, API_KEYS and WORLD capture one path
 * segment as an ID, so it can't be empty or hold a "/".
 */
const NAMESPACE = /^(?:\/admin)?\/namespaces\/([^/]+)\/([^/]+)/;

/** API_KEYS matches /api-keys, and /api-keys/{keyId}, whose ID it captures. */
const API_KEYS = /^\/api-keys(?:\/([^/]+))?$/;

/** WORLD matches every call for one world, and captures its ID and "/suspend". */
const WORLD = /^\/worlds\/([^/]+)(\/suspend$)?/;

/** keyOwner reads which namespace a stored key belongs to: one row. */
async function keyOwner(env: Env, id: string): Promise<string | undefined> {
  const row = await getDb(env)
    .prepare("SELECT namespace FROM api_keys WHERE uid = ?")
    .bind(decodeURIComponent(id))
    .first<{ namespace: string }>();
  return row?.namespace;
}

/** worldBudget returns the budget of a call for one stored world: one row. */
async function worldBudget(
  env: Env,
  id: string,
  suspends: boolean,
): Promise<Found> {
  const row = await getDb(env)
    .prepare("SELECT namespace, state FROM worlds WHERE world_id = ?")
    .bind(decodeURIComponent(id))
    .first<{ namespace: string; state: string }>();
  // Suspending always works. Once it is saved, the world has to be resumed
  // before the next one, and that has a limit.
  if (suspends && row?.state === "active") return "unlimited";
  return { kind: "worlds", owner: row?.namespace };
}

/** keysNamespace returns the namespace whose keys a call creates, lists or revokes. */
async function keysNamespace(
  c: Context<{ Bindings: Env }>,
  keyId: string | undefined,
): Promise<string | undefined> {
  if (keyId) return keyOwner(c.env, keyId);
  if (c.req.method !== "POST") return c.req.query("namespace");
  // Hono keeps the body, so the route can read it again.
  const { namespace } = await c.req.json<{ namespace?: unknown }>();
  return typeof namespace === "string" ? namespace : undefined;
}

/** find returns the budget of a call with the platform's key, if it has one. */
async function find(
  c: Context<{ Bindings: Env }>,
  path: string,
): Promise<Found | undefined> {
  const named = NAMESPACE.exec(path);
  if (named) {
    const owner = decodeURIComponent(named[1]);
    // The platform asks for "connections" every few seconds while a user
    // connects an account, and for "deleted-worlds" with each list of worlds.
    return named[2] === "connections" || named[2] === "deleted-worlds"
      ? { kind: named[2], owner }
      : { kind: "worlds", owner };
  }
  // It creates and revokes a key each time an agent asks a world something.
  const keys = API_KEYS.exec(path);
  if (keys) {
    return { kind: "api-keys", owner: await keysNamespace(c, keys[1]) };
  }
  const world = WORLD.exec(path);
  if (!world) return undefined;
  const suspends = c.req.method === "POST" && world[2] !== undefined;
  return worldBudget(c.env, world[1], suspends);
}

/**
 * ownBudget returns the budget that a call counts for. The platform sends the
 * requests of all users with one key, so each user has budgets of their own and
 * can't use up those of the others. Undefined for any other key, which has one
 * budget, and for a call that is for no known user, such as /admin/purge.
 * "unlimited" for suspending an active world.
 */
export async function ownBudget(
  c: Context<{ Bindings: Env }>,
  path: string,
  token: string,
): Promise<OwnBudget | "unlimited" | undefined> {
  const admin = c.env.WORLDS_API_ADMIN_KEY;
  if (!admin || !(await sameSecret(token, admin))) return undefined;
  try {
    const found = await find(c, path);
    if (found === "unlimited") return found;
    const { kind, owner } = found ?? {};
    return kind && owner ? { kind, owner } : undefined;
  } catch {
    // The route answers what is wrong with the path, the body or the database.
    return undefined;
  }
}
