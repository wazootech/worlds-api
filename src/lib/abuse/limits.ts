import type { Env } from "@/env";

// ---------------------------------------------------------------------------
// Limits (env-configurable, sane defaults)
// ---------------------------------------------------------------------------

export const LIMITS = {
  sparqlTimeoutMs: 5000,
  sparqlMaxQueryLength: 20_000,
  sparqlMaxResults: 1_000,
  sparqlMaxRows: 100_000, // built while a request runs, not returned
  sparqlMaxResponseBytes: 5 * 1024 * 1024, // 5 MiB of JSON body
  sparqlMaxConcurrent: 1, // SPARQL requests one isolate runs at once
  maxImportBytes: 5 * 1024 * 1024, // 5 MiB of raw body / serialized data
  maxImportQuads: 10_000,
  rateLimitRpm: 120,
  rateLimitBurst: 60,
} as const;

/**
 * ALL_USERS_LIMIT is how many times the rate limit all users together may send
 * through the platform's key in one isolate. One user has four budgets, so one
 * or two users can't use it up.
 */
export const ALL_USERS_LIMIT = 10;

function intFromEnv(
  env: Env,
  key: keyof typeof LIMITS,
  fallback: number,
  allowZero = false,
) {
  const raw =
    key === "sparqlTimeoutMs"
      ? env.SPARQL_TIMEOUT_MS
      : key === "sparqlMaxQueryLength"
        ? env.SPARQL_MAX_QUERY_LENGTH
        : key === "sparqlMaxResults"
          ? env.SPARQL_MAX_RESULTS
          : key === "sparqlMaxRows"
            ? env.SPARQL_MAX_ROWS
            : key === "sparqlMaxResponseBytes"
              ? env.SPARQL_MAX_RESPONSE_BYTES
              : key === "sparqlMaxConcurrent"
                ? env.SPARQL_MAX_CONCURRENT
                : key === "maxImportBytes"
                  ? env.MAX_IMPORT_BYTES
                  : key === "maxImportQuads"
                    ? env.MAX_IMPORT_QUADS
                    : key === "rateLimitRpm"
                      ? env.RATE_LIMIT_RPM
                      : env.RATE_LIMIT_BURST;
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  if (parsed === 0 && !allowZero) return fallback;
  return parsed;
}

export function sparqlTimeoutMs(env: Env) {
  return intFromEnv(env, "sparqlTimeoutMs", LIMITS.sparqlTimeoutMs);
}
export function sparqlMaxQueryLength(env: Env) {
  return intFromEnv(env, "sparqlMaxQueryLength", LIMITS.sparqlMaxQueryLength);
}
export function sparqlMaxResults(env: Env) {
  return intFromEnv(env, "sparqlMaxResults", LIMITS.sparqlMaxResults);
}
export function sparqlMaxRows(env: Env) {
  return intFromEnv(env, "sparqlMaxRows", LIMITS.sparqlMaxRows);
}
export function sparqlMaxResponseBytes(env: Env) {
  return intFromEnv(
    env,
    "sparqlMaxResponseBytes",
    LIMITS.sparqlMaxResponseBytes,
  );
}
export function sparqlMaxConcurrent(env: Env) {
  return intFromEnv(env, "sparqlMaxConcurrent", LIMITS.sparqlMaxConcurrent);
}
export function maxImportBytes(env: Env) {
  return intFromEnv(env, "maxImportBytes", LIMITS.maxImportBytes);
}
export function maxImportQuads(env: Env) {
  return intFromEnv(env, "maxImportQuads", LIMITS.maxImportQuads);
}
export function rateLimitRpm(env: Env) {
  // 0 explicitly disables rate limiting (used by tests and local dev).
  return intFromEnv(env, "rateLimitRpm", LIMITS.rateLimitRpm, true);
}
export function rateLimitBurst(env: Env) {
  return intFromEnv(env, "rateLimitBurst", LIMITS.rateLimitBurst);
}
