import type { Context } from "hono";
import type { Env } from "@/env";
import { sameSecret } from "@/lib/crypto";
import { getDb } from "@/lib/db";

/** OwnBudget is one user's part of what the platform's key may send. */
export interface OwnBudget {
  /** What the calls are for. Each user has a budget for each of these. */
  kind: "api-keys" | "connections" | "deleted-worlds" | "suspend" | "worlds";
  /** The user's namespace, or the ID of the world for "suspend". */
  owner: string;
}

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

/** ownerOf reads which namespace a stored world or key belongs to: one row. */
async function ownerOf(
  env: Env,
  table: "worlds" | "api_keys",
  id: string,
): Promise<string | undefined> {
  const column = table === "worlds" ? "world_id" : "uid";
  const row = await getDb(env)
    .prepare(`SELECT namespace FROM ${table} WHERE ${column} = ?`)
    .bind(decodeURIComponent(id))
    .first<{ namespace: string }>();
  return row?.namespace;
}

/** keysNamespace returns the namespace whose keys a call creates, lists or revokes. */
async function keysNamespace(
  c: Context<{ Bindings: Env }>,
  keyId: string | undefined,
): Promise<string | undefined> {
  if (keyId) return ownerOf(c.env, "api_keys", keyId);
  if (c.req.method !== "POST") return c.req.query("namespace");
  // Hono keeps the body, so the route can read it again.
  const { namespace } = await c.req.json<{ namespace?: unknown }>();
  return typeof namespace === "string" ? namespace : undefined;
}

/** find returns the budget of a call with the platform's key, if it has one. */
async function find(
  c: Context<{ Bindings: Env }>,
  path: string,
): Promise<{ kind: OwnBudget["kind"]; owner?: string } | undefined> {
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
  // Each world has its own, so that its user can't hold up a suspension.
  return world[2]
    ? { kind: "suspend", owner: decodeURIComponent(world[1]) }
    : { kind: "worlds", owner: await ownerOf(c.env, "worlds", world[1]) };
}

/**
 * ownBudget returns the budget that a call counts for. The platform sends the
 * requests of all users with one key, so each user has budgets of their own and
 * can't use up those of the others. Undefined for any other key, which has one
 * budget, and for a call that is for no known user, such as /admin/purge.
 */
export async function ownBudget(
  c: Context<{ Bindings: Env }>,
  path: string,
  token: string,
): Promise<OwnBudget | undefined> {
  const admin = c.env.WORLDS_API_ADMIN_KEY;
  if (!admin || !(await sameSecret(token, admin))) return undefined;
  try {
    const { kind, owner } = (await find(c, path)) ?? {};
    return kind && owner ? { kind, owner } : undefined;
  } catch {
    // The route answers what is wrong with the path, the body or the database.
    return undefined;
  }
}
