import { expect, it, vi } from "vitest";
import {
  makeEnv,
  sparql,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";

// Runs the real @wazootech/worlds-cloudflare engine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

it("searches long text without holding up other requests", async () => {
  const doubled = Array.from(
    { length: 13 },
    (_, step) => `BIND(CONCAT(?t${step}, ?t${step}) AS ?t${step + 1})`,
  ).join(" ");
  const started = performance.now();
  const res = await sparql(
    makeEnv(),
    WORLD_A,
    `SELECT ?found { BIND("${"a".repeat(64)}" AS ?t0) ${doubled}
      BIND(CONCAT(?t9, "b", ?t9) AS ?part)
      BIND(CONTAINS(?t13, ?part) AS ?found) }`,
  );
  expect(performance.now() - started).toBeLessThan(2_500);
  expect(await res.text()).toContain("false");
});
