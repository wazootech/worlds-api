import { ERROR_CATALOG } from "./error-catalog";
import { probeError, respondError } from "./error-response";
import { HTTPException } from "hono/http-exception";
import type {
  Context,
  ErrorHandler,
  MiddlewareHandler,
  NotFoundHandler,
} from "hono";
import type { Env } from "@/env";
import {
  ALL_USERS_LIMIT,
  checkRateLimit,
  isOriginAllowed,
  ownBudget,
  rateLimitRpm,
} from "./abuse";
import {
  concurrentWriteResponse,
  isConcurrentWriteError,
} from "./concurrent-writes";
import { sha256Hex } from "./crypto";
import { ensureControlPlaneSchema } from "./d1-schema";
import {
  embeddingFailureOf,
  embeddingFailureResponse,
} from "./embeddings/failure";
import {
  inferenceFailureResponse,
  isInferenceSizeGuard,
} from "./inference-failure";
import {
  databaseUnavailable,
  databaseUnavailableResponse,
} from "./fact-store/unavailable";
import { isShaclError, shaclFailureResponse } from "./shacl-failure";
import { isStorageLimitError, storageLimitResponse } from "./world-storage";
import { flushWriteUsage } from "./write-budget";

type AppEnv = { Bindings: Env };

export function allowedOrigin(c: Context<{ Bindings: Env }>): string | null {
  const origin = c.req.header("Origin");
  return origin && isOriginAllowed(origin, c.env as unknown as Env)
    ? origin
    : null;
}

// Per-key token-bucket rate limiting (in-memory). Exempts health, readiness,
// and OpenAPI endpoints so probes and spec fetches are never throttled.
export const rateLimitMiddleware: MiddlewareHandler<AppEnv> = async (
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

export const onAppError: ErrorHandler<AppEnv> = (err, c) => {
  // An import the world's shapes refused is the caller's to fix. Not logged: the
  // error repeats stored facts. Nor is one that inference refused.
  const refused = isShaclError(err);
  const tooLarge = isInferenceSizeGuard(err);
  const full = isStorageLimitError(err);
  if (!refused && !tooLarge && !full) console.error(err);
  const origin = allowedOrigin(c);
  if (origin) c.header("Access-Control-Allow-Origin", origin);
  c.header("Access-Control-Allow-Headers", "*");
  c.header("Access-Control-Allow-Methods", "*");
  if (refused) return shaclFailureResponse(c, err);
  if (isConcurrentWriteError(err)) return concurrentWriteResponse(c);
  const unavailable = databaseUnavailable(err);
  if (unavailable) return databaseUnavailableResponse(c, unavailable);
  if (full) return storageLimitResponse(c);
  if (tooLarge) return inferenceFailureResponse(c, err);
  // The validator's answer to a body that isn't sent as application/json.
  if (err instanceof HTTPException && err.status === 415) {
    return respondError(c, {
      code: "UNSUPPORTED_CONTENT_TYPE",
      message: "Send the request body with Content-Type: application/json.",
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  if (
    err instanceof SyntaxError ||
    (typeof message === "string" &&
      (message.includes("Unexpected end of JSON") ||
        message.includes("Malformed JSON in request body")))
  ) {
    return respondError(c, {
      code: "INVALID_ARGUMENT",
      message: "Invalid JSON body",
    });
  }
  // A write route whose embedder threw (outage, wrong-length vectors): the
  // SDK wrote nothing, so answer with its typed embedding error.
  const embedding = embeddingFailureOf(err);
  if (embedding) return embeddingFailureResponse(c, embedding);
  return respondError(c, {
    code: "INTERNAL",
    message: "Internal server error",
  });
};

export const onNotFound: NotFoundHandler<AppEnv> = (c) => {
  const origin = allowedOrigin(c);
  if (origin) c.header("Access-Control-Allow-Origin", origin);
  return respondError(c, { code: "NOT_FOUND", message: "Not found" });
};

// Initialize control-plane DDL once per Worker isolate before application routes.
// /health remains a liveness probe; /ready also verifies the initialized schema.
let schemaInitialized = false;

export const schemaInitMiddleware: MiddlewareHandler<AppEnv> = async (
  c,
  next,
) => {
  const path = new URL(c.req.url).pathname;
  if (path === "/health" || path === "/openapi.json") return next();

  if (!schemaInitialized) {
    const db = (c.env as unknown as Env).DB;
    if (db && typeof db.exec === "function") {
      try {
        await ensureControlPlaneSchema(db);
        schemaInitialized = true;
      } catch (error) {
        if (path === "/ready") {
          return c.json(
            {
              status: "not_ready",
              ...probeError,
            },
            ERROR_CATALOG.SERVICE_UNAVAILABLE.status,
          );
        }
        throw error;
      }
    }
  }
  return next();
};

// Store the rows the data plane wrote during the request. A no-op when the
// write budget is off, since nothing is counted then.
export const flushUsageMiddleware: MiddlewareHandler<AppEnv> = async (
  c,
  next,
) => {
  await next();
  await flushWriteUsage(c.env as unknown as Env);
};
