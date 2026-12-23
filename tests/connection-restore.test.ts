import { describe, expect, it, vi } from "vitest";
import { runPurgeSweep } from "@/lib/purge";
import {
  empty,
  failure,
  OTHER,
  PREPARED,
  useCloudflareAccount,
} from "./helpers/cloudflare-account";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const cloud = useCloudflareAccount();
const { setup, upload, activate, connect, user, newWorld, size, stored } =
  cloud;

const remove = (world: string) => user("DELETE", `/worlds/${world}`);
/** Only the platform restores a world, with the admin key. */
const restore = (world: string) =>
  cloud.call("POST", `/worlds/${world}/undelete`);
const expire = () =>
  cloud.ours
    .prepare(
      "UPDATE worlds SET expire_time = '2020-01-01' WHERE state = 'deleted'",
    )
    .run();
const purged = () =>
  stored("SELECT world_id FROM worlds WHERE purge_status = 'purged'");

describe("a deleted world in a disconnected account", () => {
  it("doesn't stop the user from connecting another account", async () => {
    const { id } = await connect();
    const world = await newWorld();
    await setup("DELETE", `/${id}`);
    const refused = [409, "WORLDS_IN_OTHER_ACCOUNT"];
    expect(failure(await setup("POST", "", OTHER))).toEqual(refused);
    expect((await remove(world)).status).toBe(204);
    const { body } = await setup("GET", `/${id}`);
    expect(body.connection).toMatchObject({ worlds: 0, deletedWorlds: 1 });
    expect((await setup("POST", "", OTHER)).status).toBe(200);
  });

  it("can be restored, unless another account is connected", async () => {
    const { id } = await connect();
    const world = await newWorld();
    await setup("DELETE", `/${id}`);
    await remove(world);
    expect((await restore(world)).status).toBe(200);
    await remove(world);
    const other = await setup("POST", "", OTHER);
    const refused = await restore(world);
    expect(failure(refused)).toEqual([409, "WORLD_RESTORE_BLOCKED"]);
    expect(refused.body.error.message).toContain("Disconnect the other");
    await setup("DELETE", `/${other.body.connection.id}`);
    expect((await restore(world)).status).toBe(200);
    expect((await activate(await upload())).status).toBe(200);
    expect(await size(world)).toBe(300);
  });

  it("is finished on our side once it can't be restored", async () => {
    const { id } = await connect();
    const [first, second] = [await newWorld(), await newWorld()];
    await setup("DELETE", `/${id}`);
    await remove(first);
    expect(await runPurgeSweep(cloud.env)).toEqual({ purged: 0, failed: 0 });
    await expire();
    expect(await runPurgeSweep(cloud.env)).toEqual({ purged: 1, failed: 0 });
    expect(await purged()).toEqual([{ world_id: first }]);
    const named = "SELECT world_id FROM worlds WHERE display_name != world_id";
    expect(await stored(named)).toEqual([{ world_id: second }]);
    const known = await stored("SELECT world_id FROM world_storage");
    expect(known).not.toContainEqual({ world_id: first });
    expect((await activate(await upload(PREPARED))).status).toBe(200);
    expect(await size(second)).toBe(300);
  });

  it("waits for its database while that is only lost", async () => {
    const { id } = await connect();
    await remove(await newWorld());
    await expire();
    await empty(cloud.theirs);
    await setup("GET", `/${id}`);
    expect(await runPurgeSweep(cloud.env)).toEqual({ purged: 0, failed: 0 });
    expect(await purged()).toEqual([]);
  });
});

it("never restores a world that was given up", async () => {
  const { id, address } = await connect();
  const [living, deleted] = [await newWorld(), await newWorld()];
  await remove(deleted);
  await empty(cloud.theirs);
  const body = { address, lostWorlds: 1 };
  const started = await setup("POST", `/${id}/start-empty`, body);
  expect(started.body.removedWorldIds.sort()).toEqual([living, deleted].sort());
  for (const world of [living, deleted]) {
    const refused = [409, "WORLD_RESTORE_BLOCKED"];
    expect(failure(await restore(world))).toEqual(refused);
  }
});
