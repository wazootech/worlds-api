import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  checkRateLimit,
  MAX_BUCKETS,
  rateLimitBuckets,
} from "@/lib/abuse/rate-limit";
import type { Env } from "@/env";

// A used up bucket is full again after 30 seconds.
const env = { RATE_LIMIT_RPM: "4", RATE_LIMIT_BURST: "2" } as Env;
const FULL_MS = 30_000;
const allowed = (key: string) => checkRateLimit(key, env).allowed;
/** Uses up a bucket: its first request comes on top of the burst. */
const useUp = (key: string) => [1, 2, 3].forEach(() => allowed(key));

let start = Date.parse("2027-01-01T00:00:00Z");
beforeEach(() => {
  // Later than the last test, so that its buckets are dropped.
  start += 60 * 60_000;
  vi.useFakeTimers({ now: start, toFake: ["Date"] });
});
afterEach(() => vi.useRealTimers());

it("forgets a bucket only once it is full again", () => {
  useUp("a");
  vi.setSystemTime(start + FULL_MS - 1);
  allowed("b");
  expect(rateLimitBuckets()).toBe(2);
  vi.setSystemTime(start + FULL_MS);
  allowed("c");
  expect(rateLimitBuckets()).toBe(2);
});

it("fills a bucket at the rate, up to the burst", () => {
  useUp("a");
  expect(allowed("a")).toBe(false);
  vi.setSystemTime(start + FULL_MS / 2);
  expect([allowed("a"), allowed("a")]).toEqual([true, false]);
  vi.setSystemTime(start + 10 * FULL_MS);
  expect([1, 2, 3].map(() => allowed("a"))).toEqual([true, true, false]);
});

it("never remembers more than the most, and drops the least used first", () => {
  useUp("first");
  useUp("second");
  for (let n = 2; n < MAX_BUCKETS; n++) allowed(`n${n}`);
  expect(rateLimitBuckets()).toBe(MAX_BUCKETS);
  expect(allowed("first")).toBe(false);
  allowed("new");
  expect(rateLimitBuckets()).toBe(MAX_BUCKETS);
  // "second" was dropped. "first" was used after it, so it is still used up.
  expect(allowed("first")).toBe(false);
  expect(allowed("second")).toBe(true);
});
