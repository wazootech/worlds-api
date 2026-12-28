import type { MiddlewareHandler } from "hono";
import type { Env } from "@/env";
import { sha256Hex } from "@/lib/crypto";
import { respondError } from "@/lib/error-response";
import { ALL_USERS_LIMIT, rateLimitRpm } from "./limits";
import { ownBudget } from "./own-budget";
import { checkRateLimit } from "./rate-limit";

/**
 * rateLimitMiddleware limits the requests of each key, in memory. Exempts
 * health, readiness and OpenAPI, so probes and spec fetches are never refused.
 */
export const rateLimitMiddleware: MiddlewareHandler<{ Bindings: Env }> = async (
  c,
  next,
) => {
  const path = new URL(c.req.url).pathname;
  if (path === "/health" || path === "/ready" || path === "/openapi.json") {
    return next();
  }
  const env = c.env as unknown as Env;
  // Without a limit, there is no need to look up whom a call is for.
  if (rateLimitRpm(env) <= 0) return next();

  const header = c.req.header("Authorization");
  const token = header?.startsWith("Bearer ")
    ? header.slice("Bearer ".length).trim()
    : "";
  const key = token ? await sha256Hex(token) : "anonymous";
  const own = await ownBudget(c, path, token);
  if (own === "unlimited") return next();
  let decision = own
    ? checkRateLimit(`key:${key}:${own.kind}:${own.owner}`, env)
    : checkRateLimit(`key:${key}`, env);
  if (own && decision.allowed) {
    // All users together have a limit too, for each kind of call. A refused
    // call doesn't count here.
    const all = `key:${key}:all-users:${own.kind}`;
    decision = checkRateLimit(all, env, ALL_USERS_LIMIT);
  }
  if (!decision.allowed) {
    c.header("Retry-After", String(decision.retryAfterSeconds));
    return respondError(c, {
      code: "RATE_LIMITED",
      message: `Too many requests. Retry after ${decision.retryAfterSeconds} second(s).`,
    });
  }
  return next();
};
