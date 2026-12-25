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
  db.raw.exec("DELETE FROM namespace_total_storage");
});

const limit = (token: string, worldBytes?: number | null) =>
  limits(token, worldBytes === undefined ? undefined : { worldBytes });

async function limits(token: string, body?: object) {
  const init = body ? { method: "PUT", body: JSON.stringify(body) } : {};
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
    defaultWorldBytes: 37_500_000,
    effectiveWorldBytes: 37_500_000,
    namespaceBytes: 375_000_000,
  });
  expect(before.body.storedBytes).toBeGreaterThan(0);

  expect((await limit("admin-key", 50)).body).toMatchObject({
    worldBytes: 50,
    effectiveWorldBytes: 50,
    namespaceBytes: 500,
  });
  expect((await importTurtle(makeEnv(), WORLD_A, "two")).status).toBe(413);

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

it("limits all worlds together, deleted ones included", async () => {
  expect((await importTurtle(makeEnv(), WORLD_A, "one")).status).toBe(200);
  const { storedBytes } = (await limits("admin-key")).body;
  const totalBytes = storedBytes + 50;

  expect((await limits("admin-key", { totalBytes })).body).toMatchObject({
    worldBytes: null,
    effectiveWorldBytes: 37_500_000,
    totalBytes,
    namespaceBytes: totalBytes,
  });
  const refused = await importTurtle(makeEnv(), WORLD_A, "two");
  expect(refused.status).toBe(413);
  expect(JSON.stringify(await readJson(refused))).toContain(
    "Deleted worlds still use storage for 30 days.",
  );

  db.raw.exec(
    `UPDATE worlds SET state = 'deleted' WHERE world_id = '${WORLD_A}'`,
  );
  expect((await limits("admin-key")).body.storedBytes).toBe(storedBytes);
  db.raw.exec(
    `UPDATE worlds SET state = 'active' WHERE world_id = '${WORLD_A}'`,
  );

  expect((await limits("admin-key", { totalBytes: null })).body).toMatchObject({
    totalBytes: null,
    namespaceBytes: 375_000_000,
  });
  expect((await importTurtle(makeEnv(), WORLD_A, "two")).status).toBe(200);
});

it("keeps the limit that a request leaves out", async () => {
  await limits("admin-key", { totalBytes: 60_000_000 });
  await limits("admin-key", { worldBytes: 40_000_000 });
  expect((await limits("admin-key")).body).toMatchObject({
    worldBytes: 40_000_000,
    totalBytes: 60_000_000,
    namespaceBytes: 60_000_000,
  });
  expect((await limits("admin-key", {})).status).toBe(400);
  expect((await limits("admin-key", { totalBytes: 0 })).status).toBe(400);
  expect((await limits("w-token", { totalBytes: 1 })).status).toBe(403);
});

it("sets a total with keepTotal only where none was chosen", async () => {
  const choose = (totalBytes: number | null, keepTotal?: boolean) =>
    limits("admin-key", { totalBytes, keepTotal });
  expect((await choose(60_000_000, true)).body).toMatchObject({
    totalBytes: 60_000_000,
  });
  await choose(90_000_000);
  expect((await choose(60_000_000, true)).body).toMatchObject({
    totalBytes: 90_000_000,
  });
  await choose(null);
  expect((await choose(60_000_000, true)).body).toMatchObject({
    totalBytes: null,
    namespaceBytes: 375_000_000,
  });
});
