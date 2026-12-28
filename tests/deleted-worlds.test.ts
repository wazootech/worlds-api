import { beforeEach, expect, it } from "vitest";
import {
  addWorld,
  db,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

useCleanupHarness();

const OTHER = "w_00000000000000000000000008";
const UNKNOWN = "w_00000000000000000000000007";
const DATES = {
  deleteTime: "2026-12-01T00:00:00.000Z",
  expireTime: "2026-12-31T00:00:00.000Z",
};

const ask = (token: string, query: string) =>
  http(makeEnv(), token, `/admin/namespaces/ns-1/deleted-worlds${query}`);
const deleted = async (...ids: string[]) => {
  const res = await ask("admin-key", `?worldIds=${ids.join(",")}`);
  expect(res.status).toBe(200);
  return ((await readJson(res)) as { worlds: object[] }).worlds;
};
const markDeleted = (id: string, purge = "pending") =>
  db.raw
    .prepare(
      "UPDATE worlds SET state = 'deleted', purge_status = ?, delete_time = ?, expire_time = ? WHERE world_id = ?",
    )
    .run(purge, DATES.deleteTime, DATES.expireTime, id);

beforeEach(async () => {
  db.raw.exec("DELETE FROM worlds");
  await addWorld(WORLD_A, "ns-1");
  await addWorld(WORLD_B, "ns-1");
});

it("returns the deleted worlds among the given ones, with their dates", async () => {
  expect(await deleted(WORLD_A, WORLD_B)).toEqual([]);
  markDeleted(WORLD_A);
  expect(await deleted(WORLD_A, WORLD_B, UNKNOWN)).toEqual([
    { id: WORLD_A, ...DATES },
  ]);
  expect(await deleted(WORLD_B)).toEqual([]);
});

it("includes a purged world, and none of another namespace", async () => {
  await addWorld(OTHER, "ns-2");
  markDeleted(WORLD_A, "purged");
  markDeleted(OTHER);
  expect(await deleted(WORLD_A, OTHER)).toEqual([{ id: WORLD_A, ...DATES }]);
});

it("sees a delete with a world's key, and keeps its dates on the next one", async () => {
  const remove = (token: string) =>
    http(makeEnv(), token, `/worlds/${WORLD_A}`, { method: "DELETE" });
  expect((await remove("w-token")).status).toBe(204);
  const [first] = await deleted(WORLD_A);
  expect(first).toMatchObject({ id: WORLD_A });
  expect((await remove("admin-key")).status).toBe(404);
  expect(await deleted(WORLD_A)).toEqual([first]);
});

it("is for the admin key only, and needs 1 to 100 world IDs", async () => {
  expect((await ask("w-token", `?worldIds=${WORLD_A}`)).status).toBe(403);
  const many = (n: number) => `?worldIds=${Array(n).fill(WORLD_A).join(",")}`;
  for (const bad of ["", "?worldIds=", `?worldIds=${WORLD_A},`, many(101)]) {
    expect((await ask("admin-key", bad)).status).toBe(400);
  }
  expect((await ask("admin-key", many(100))).status).toBe(200);
});

it("has a rate limit of its own for each user", async () => {
  const env = makeEnv({
    WORLDS_API_ADMIN_KEY: "rate-test-key",
    RATE_LIMIT_RPM: "1",
    RATE_LIMIT_BURST: "1",
  });
  const status = async (namespace: string, call: string) =>
    (await http(env, "rate-test-key", `/admin/namespaces/${namespace}/${call}`))
      .status;
  const list = `deleted-worlds?worldIds=${WORLD_A}`;
  const statuses = [];
  for (let n = 0; n < 3; n++) statuses.push(await status("ns-1", list));
  expect(statuses).toEqual([200, 200, 429]);
  expect(await status("ns-2", list)).toBe(200);
  expect(await status("ns-1", "write-budget")).toBe(200);
});
