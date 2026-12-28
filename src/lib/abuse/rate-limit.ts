import type { Env } from "@/env";
import { rateLimitBurst, rateLimitRpm } from "./limits";

// ---------------------------------------------------------------------------
// Per-key token-bucket rate limiting (in-memory, no external state)
//
// Buckets are keyed by the (SHA-256 hashed) bearer token so each data-plane
// key gets an independent budget. State is per-isolate by design: a
// standalone deployment protects itself without any control-plane
// dependency, and Cloudflare eviction simply resets budgets.
// ---------------------------------------------------------------------------

interface Bucket {
  tokens: number;
  last: number; // last refill timestamp, ms epoch
}

const buckets = new Map<string, Bucket>();

/** MAX_BUCKETS is the most budgets that one isolate remembers. */
export const MAX_BUCKETS = 10_000;

export type RateLimitDecision =
  | { allowed: true }
  | {
      allowed: false;
      retryAfterSeconds: number;
    };

/**
 * dropBuckets makes room for a new bucket. The map is in the order of last use,
 * so this looks only at buckets that it drops, and at one more. A bucket that
 * had time to fill up is the same as none. At the most, the one that was not
 * used for the longest time goes.
 */
function dropBuckets(now: number, fillMs: number) {
  for (const [key, { last }] of buckets) {
    if (now - last < fillMs && buckets.size < MAX_BUCKETS) return;
    buckets.delete(key);
  }
}

/** rateLimitBuckets tells how many budgets this isolate remembers. */
export function rateLimitBuckets(): number {
  return buckets.size;
}

/** checkRateLimit counts a request for `key`, with `times` the usual limit. */
export function checkRateLimit(
  key: string,
  env: Env,
  times = 1,
): RateLimitDecision {
  const rpm = rateLimitRpm(env) * times;
  if (rpm <= 0) return { allowed: true }; // explicitly disabled

  const burst = Math.max(1, rateLimitBurst(env) * times);
  const now = Date.now();
  const bucket = buckets.get(key);
  if (!bucket) {
    dropBuckets(now, (burst * 60_000) / rpm);
    buckets.set(key, { tokens: burst, last: now });
    return { allowed: true };
  }

  const elapsedSeconds = (now - bucket.last) / 1000;
  bucket.tokens = Math.min(burst, bucket.tokens + (elapsedSeconds * rpm) / 60);
  bucket.last = now;
  // Moves it to the end, where the last used ones are.
  buckets.delete(key);
  buckets.set(key, bucket);

  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    return { allowed: true };
  }

  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((1 - bucket.tokens) / (rpm / 60)),
  );
  return { allowed: false, retryAfterSeconds };
}
