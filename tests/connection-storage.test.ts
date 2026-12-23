import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  empty,
  failure,
  PREPARED,
  useCloudflareAccount,
} from "./helpers/cloudflare-account";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const cloud = useCloudflareAccount();
const { setup, upload, activate, connect, user, newWorld, size, stored } =
  cloud;

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const create = () => user("POST", "/worlds", {});
/** What wazoo-api sees of a world, with the admin key. */
const seen = async (world: string) =>
  (await cloud.call("GET", `/worlds/${world}`)).body;
const storage = async () =>
  (await setup("GET")).body.connections[0].storageId as string | undefined;
const startEmpty = (
  { id, address }: { id: string; address: string },
  lostWorlds: number,
) => setup("POST", `/${id}/start-empty`, { address, lostWorlds });

describe("the ID of a storage", () => {
  it("stays the same until the worlds in it are given up", async () => {
    const prepared = await upload();
    expect(await storage()).toBeUndefined();
    await activate(prepared);
    const first = await storage();
    expect(first).toMatch(/^sto_/);
    const next = await upload({ ...PREPARED, replaceKey: true });
    expect((await activate(next)).status).toBe(200);
    await setup("DELETE", `/${next.id}`);
    expect(await storage()).toBe(first);
    const again = await connect();
    expect(await storage()).toBe(first);

    const world = await newWorld();
    await empty(cloud.theirs);
    expect(failure(await activate(again))).toEqual([409, "DATABASE_LOST"]);
    expect(await storage()).toBe(first);
    cloud.around = async (path, send) => {
      if (path === "/v1/write") throw new TypeError("connection lost");
      return send();
    };
    expect((await startEmpty(again, 1)).status).toBe(502);
    const second = await storage();
    expect(second).not.toBe(first);
    cloud.around = undefined;
    const { body } = await startEmpty(again, 1);
    expect(body.removedWorldIds).toEqual([world]);
    expect(body.connection.storageId).toBe(second);
    const created = await newWorld();
    expect(await size(created)).toBe(300);
    expect((await seen(created)).storageId).toBe(second);
  });

  it("is shown only to the admin key", async () => {
    const ours = await create();
    expect(await seen(ours.body.id)).not.toHaveProperty("storageId");
    await connect();
    const created = await create();
    const { id } = created.body;
    expect((await seen(id)).storageId).toBe(await storage());
    const answers = [
      created,
      await user("GET", `/worlds/${id}`),
      await user("GET", "/worlds"),
      await user("PATCH", `/worlds/${id}`, { displayName: "y" }),
      await user("DELETE", `/worlds/${id}`),
    ];
    for (const answer of answers) {
      expect(answer.status).toBeLessThan(300);
      expect(JSON.stringify(answer.body)).not.toMatch(/sto_|storageId/);
    }
  });
});

it.each(["before", "after"])(
  "never puts a world into a new storage that came %s its check",
  async (moment) => {
    const uploaded = await connect();
    const first = await storage();
    cloud.around = async (path, send) => {
      if (path !== "/v1/read") return send();
      cloud.around = undefined;
      const answer = moment === "after" ? await send() : undefined;
      await empty(cloud.theirs);
      const started = await startEmpty(uploaded, 1);
      expect(started.body.removedWorldIds).toHaveLength(1);
      return answer ?? send();
    };
    const { status, body } = await create();
    expect(status).toBe(moment === "after" ? 201 : 503);
    expect(
      await stored("SELECT world_id FROM worlds WHERE state != 'deleted'"),
    ).toEqual([]);
    if (moment === "after") {
      const [connection] = (await setup("GET")).body.connections;
      expect(connection.removedWorldIds).toEqual([body.id]);
      expect(connection.storageId).not.toBe(first);
      const rows = await stored("SELECT storage_id FROM worlds");
      expect(rows).toEqual([{ storage_id: first }]);
    }
  },
);

it("isn't fooled by an old copy that comes back after a new start", async () => {
  const uploaded = await connect();
  await newWorld();
  await empty(cloud.theirs);
  const old = (await storage()) ?? uploaded.id;
  expect((await startEmpty(uploaded, 1)).status).toBe(200);
  const world = await newWorld();
  // Time Travel brings back the ID of the old storage.
  await cloud.theirs
    .prepare("UPDATE wazoo_connection SET id = ?")
    .bind(old)
    .run();
  expect((await cloud.read(world)).status).toBe(503);
  expect((await create()).status).toBe(503);
  expect(failure(await activate(uploaded))).toEqual([409, "DATABASE_MISMATCH"]);
});
