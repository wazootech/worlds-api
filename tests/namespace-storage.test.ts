import { beforeEach, expect, it } from "vitest";
import {
  db,
  http,
  importTurtle,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

useCleanupHarness();

beforeEach(() => {
  db.raw.exec("DELETE FROM world_storage");
  db.raw.exec("DELETE FROM namespace_storage_limit");
});

async function limit(token: string, worldBytes?: number | null) {
  const init =
    worldBytes === undefined
      ? {}
      : { method: "PUT", body: JSON.stringify({ worldBytes }) };
  const path = "/admin/namespaces/ns-1/storage-limit";
  const res = await http(makeEnv(), token, path, init);
  return {
    status: res.status,
    body: (await readJson(res)) as { storedBytes: number },
  };
}

it("sets, applies and clears a namespace's limit", async () => {
  expect((await importTurtle(makeEnv(), WORLD_A, "one")).status).toBe(200);
  const before = await limit("admin-key");
  expect(before.body).toMatchObject({
    worldBytes: null,
    defaultWorldBytes: 100_000_000,
    effectiveWorldBytes: 100_000_000,
    namespaceBytes: 1_000_000_000,
  });
  expect(before.body.storedBytes).toBeGreaterThan(0);

  expect((await limit("admin-key", 50)).body).toMatchObject({
    worldBytes: 50,
    effectiveWorldBytes: 50,
    namespaceBytes: 500,
  });
  expect((await importTurtle(makeEnv(), WORLD_A, "two")).status).toBe(422);

  expect((await limit("admin-key", null)).body).toEqual(before.body);
  expect((await importTurtle(makeEnv(), WORLD_A, "two")).status).toBe(200);
});

it("is for the admin key only, and needs a real limit", async () => {
  expect((await limit("w-token")).status).toBe(403);
  expect((await limit("w-token", 1_000)).status).toBe(403);
  for (const bad of [0, -1, 1.5, 10_000_000_001]) {
    expect((await limit("admin-key", bad)).status).toBe(400);
  }
});
