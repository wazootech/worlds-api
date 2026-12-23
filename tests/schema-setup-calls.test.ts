import { expect, it, vi } from "vitest";
import { clearSdkCache } from "@/lib/world-db";
import {
  db,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

// Runs the real @wazootech/worlds-cloudflare engine and counts how often a
// request sets up the database.
vi.setConfig({ testTimeout: 60_000 });
useCleanupHarness();

/** The statements that only setup runs: its record, its DDL and its checks. */
const SETUP =
  /worlds_data_plane_|^CREATE |^ALTER |pragma_table_info|PRAGMA table_info/;

/** countSetup answers one request and returns its setup calls and its batches. */
async function countSetup(
  binding: typeof db,
  path: string,
  body: unknown,
): Promise<{ setup: number; batches: number; response: Response }> {
  const prepare = vi.spyOn(binding, "prepare");
  const batch = vi.spyOn(binding, "batch");
  const response = await http(
    makeEnv(),
    "w-token",
    `/worlds/${WORLD_A}/${path}`,
    { method: "POST", body: JSON.stringify(body) },
  );
  const setup = prepare.mock.calls.filter(([sql]) => SETUP.test(sql)).length;
  const batches = batch.mock.calls.length;
  prepare.mockRestore();
  batch.mockRestore();
  expect(response.status, await response.clone().text()).toBe(200);
  return { setup, batches, response };
}

const facts = (from: number, count: number) => ({
  data: Array.from(
    { length: count },
    (_, i) => `<urn:s${from + i}> <urn:p> "fact ${from + i}" .`,
  ).join("\n"),
  contentType: "application/n-quads",
});

it("sets a database up once, then asks once per isolate", async () => {
  await countSetup(db, "import", facts(0, 1));
  clearSdkCache();
  const cold = await countSetup(db, "import", facts(1, 1));
  const warm = await countSetup(db, "import", facts(2, 1));

  const change = {
    kind: "update",
    subject: "urn:s0",
    predicate: "urn:p",
    object: "changed",
  };
  const preview = await countSetup(db, "mcp", { change });
  const { revision } = await readJson<{ revision: string }>(preview.response);
  const guarded = await countSetup(db, "mcp", { change, revision });
  const large = await countSetup(db, "import", facts(10, 8000));

  expect(large.batches).toBeGreaterThan(1);
  expect({
    cold: cold.setup,
    warm: warm.setup,
    guarded: guarded.setup,
    large: large.setup,
  }).toEqual({ cold: 1, warm: 0, guarded: 0, large: 0 });
});
