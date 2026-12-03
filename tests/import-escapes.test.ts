import { expect, it, vi } from "vitest";
import {
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";

// Runs the real @wazootech/worlds-cloudflare engine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

it("text with a literal backslash code survives an import and an export", async () => {
  const code = String.raw`<urn:s> <urn:code> "C:\\u0041 \\uD83D" .`;
  for (const contentType of ["text/turtle", "application/n-quads"]) {
    const path = `/worlds/${WORLD_A}/import`;
    const body = JSON.stringify({ data: code, contentType });
    const res = await http(makeEnv(), "w-token", path, {
      method: "POST",
      body,
    });
    expect(res.status).toBe(200);
  }
  const path = `/worlds/${WORLD_A}/export?format=application%2Fn-quads`;
  const res = await http(makeEnv(), "w-token", path);
  expect((await res.text()).trim()).toBe(code);
});
