import { expect, it, vi } from "vitest";
import {
  call,
  db,
  envOf,
  storedUsage,
  useUsageDb,
  WORLD,
} from "./helpers/world-usage-harness";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

useUsageDb();

/** The app with module state of its own, as a second isolate has it. */
async function isolate() {
  vi.resetModules();
  return (await import("@/app")).default;
}

it("stores exactly 200 for 200 overlapping requests in two isolates", async () => {
  const isolates = [await isolate(), await isolate()];
  let open = 0;
  let overlapped = 0;
  let batches = 0;
  // A slow D1: each flush takes 7 seconds, so requests arrive during it.
  const batch = async (statements: any[]) => {
    batches++;
    open++;
    await new Promise((resolve) => setTimeout(resolve, 7_000));
    const results = await db.batch(statements);
    open--;
    return results;
  };
  const env = envOf({ DB: { ...db, batch } });

  // 20 at the same moment, every 4 seconds, half of them in each isolate.
  const responses = Array.from({ length: 200 }, async (_, i) => {
    await new Promise((resolve) =>
      setTimeout(resolve, 4_000 * Math.floor(i / 20)),
    );
    if (open > 0) overlapped++;
    return call(
      `/worlds/${WORLD}/sparql`,
      "ns-key",
      { query: "ASK { ?s ?p ?o }" },
      env,
      undefined,
      isolates[i % 2],
    );
  });
  let done = false;
  const all = Promise.all(responses).finally(() => (done = true));
  while (!done) {
    await vi.advanceTimersByTimeAsync(50);
    await new Promise((resolve) => setImmediate(resolve)); // real I/O
  }
  for (const response of await all) expect(response.status).toBe(200);
  await vi.advanceTimersByTimeAsync(30_000);

  expect(overlapped).toBeGreaterThan(50);
  expect(batches).toBeGreaterThanOrEqual(6);
  expect(storedUsage()).toEqual([["2026-12-04", 200, 200, 0, 0]]);
});
