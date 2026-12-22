import { expect, it, vi } from "vitest";
import type { Env } from "@/env";
import {
  http,
  makeEnv,
  useCleanupHarness,
} from "./helpers/byok-cleanup-harness";

useCleanupHarness();

/** The test database, which reports `size` like D1 does. */
function envOfSize(size?: number): Env {
  const env = makeEnv();
  const real = env.DB;
  env.DB = {
    prepare: (sql: string) =>
      sql === "SELECT 1"
        ? { all: async () => ({ results: [], meta: { size_after: size } }) }
        : real.prepare(sql),
    batch: real.batch,
  } as unknown as Env["DB"];
  return env;
}

it("gives the size to the admin key only", async () => {
  const get = (token: string) =>
    http(envOfSize(512_000), token, "/admin/database-size");
  const res = await get("admin-key");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ bytes: 512_000, maxBytes: 1e10 });

  for (const token of ["w-token", "unknown"]) {
    const refused = await get(token);
    expect([401, 403]).toContain(refused.status);
    expect(await refused.text()).not.toContain("512");
  }
});

it("fails rather than report a size it doesn't know", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const res = await http(envOfSize(), "admin-key", "/admin/database-size");
  expect(res.status).toBe(500);
});
