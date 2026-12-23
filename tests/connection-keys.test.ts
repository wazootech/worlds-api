import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  empty,
  failure,
  PREPARED,
  useCloudflareAccount,
} from "./helpers/cloudflare-account";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const cloud = useCloudflareAccount();
const { setup, upload, activate, connect, newWorld, size, stored } = cloud;
const NEW_KEK = btoa("n".repeat(32));
const REPLACE = { ...PREPARED, replaceKey: true };

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const versions = async () =>
  (
    await stored(
      "SELECT kek_version FROM connection_keys WHERE state != 'old' ORDER BY state",
    )
  ).map(({ kek_version }) => kek_version);
const secret = (version: 1 | 2, value?: string) =>
  Object.assign(cloud.env, { [`EMBEDDING_KEK_V${version}`]: value });

describe("after the secret was replaced", () => {
  it("a check and an activation store the key with the new one", async () => {
    const { id, ...uploaded } = await connect();
    secret(2, NEW_KEK);
    await setup("GET", `/${id}`);
    expect(await versions()).toEqual([2]);

    const next = await upload(REPLACE);
    expect((await activate(next)).status).toBe(200);
    secret(1);
    expect((await setup("GET", `/${id}`)).body.connection.check.ok).toBe(true);
    expect(failure(await activate({ id, ...uploaded }))).toEqual([
      400,
      "INVALID_ADDRESS",
    ]);
  });

  it.each([PREPARED, REPLACE])(
    "a key that can't be opened any more is replaced, with %o",
    async (input) => {
      const old = await connect();
      const world = await newWorld();
      const unused = await upload(REPLACE);
      secret(1);
      secret(2, NEW_KEK);

      const next = await upload(input);
      expect(next.id).toBe(old.id);
      expect([old.worker, unused.worker]).not.toContain(next.worker);
      // Asking again returns the same one, now that it can be opened.
      expect(await upload(input)).toEqual(next);
      const { status, body } = await activate(next);
      expect(status).toBe(200);
      const { oldWorkers } = body.connection;
      expect(oldWorkers.sort()).toEqual([old.worker, unused.worker].sort());
      expect(await size(world)).toBe(300);
    },
  );

  it("two requests at once get the same new key", async () => {
    await connect();
    await upload(REPLACE);
    secret(1);
    secret(2, NEW_KEK);
    const [one, two] = await Promise.all([upload(), upload()]);
    expect(one).toEqual(two);
    expect((await activate(one)).status).toBe(200);
  });
});

describe("start empty", () => {
  const lose = async () => {
    const uploaded = await connect();
    await newWorld();
    await empty(cloud.theirs);
    return uploaded;
  };
  const startEmpty = ({ id, address }: { id: string; address: string }) =>
    setup("POST", `/${id}/start-empty`, { address, lostWorlds: 1 });

  it("uses a new key also when it is asked again", async () => {
    const old = await lose();
    expect((await startEmpty(old)).status).toBe(200);
    const next = await upload(REPLACE);
    const { status, body } = await startEmpty(next);
    expect(status).toBe(200);
    expect(body.connection.oldWorkers).toEqual([old.worker]);
    expect(body.removedWorldIds).toHaveLength(1);
    cloud.workers.delete(old.worker);
    expect(await size(await newWorld())).toBe(300);
  });

  it("doesn't take the new storage from another request", async () => {
    const uploaded = await lose();
    let second: ReturnType<typeof startEmpty> | undefined;
    let finishFirst = () => {};
    const first = new Promise<void>((resolve) => (finishFirst = resolve));
    cloud.around = async (path, send) => {
      if (path !== "/v1/write" || second) return send();
      // The first has stored the new ID, but the database doesn't hold it yet.
      await new Promise<void>((looked) => {
        cloud.around = async (asked, sendSecond) => {
          const answer = await sendSecond();
          if (asked === "/v1/read") {
            // The second saw no ID, and goes on once the first is done.
            cloud.around = undefined;
            looked();
            await first;
          }
          return answer;
        };
        second = startEmpty(uploaded);
      });
      return send();
    };
    expect((await startEmpty(uploaded)).status).toBe(200);
    finishFirst();
    expect(failure(await second!)).toEqual([409, "LOST_WORLDS_CHANGED"]);

    const again = await startEmpty(uploaded);
    expect(again.status).toBe(200);
    expect(again.body.removedWorldIds).toHaveLength(1);
    expect(again.body.connection.check.ok).toBe(true);
    expect(await size(await newWorld())).toBe(300);
  });
});
