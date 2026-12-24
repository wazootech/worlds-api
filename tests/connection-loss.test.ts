import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  empty,
  failure,
  PREPARED,
  useCloudflareAccount,
} from "./helpers/cloudflare-account";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const cloud = useCloudflareAccount();
const { setup, upload, activate, connect, user, newWorld, read, size, stored } =
  cloud;

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("a lost database", () => {
  it("is never replaced by a normal activation, only when asked", async () => {
    const uploaded = await connect();
    const world = await newWorld();
    await empty(cloud.theirs);
    const { body } = await setup("GET", `/${uploaded.id}`);
    expect(body.connection.check).toEqual({ ok: false, code: "DATABASE_LOST" });
    expect((await read(world)).status).toBe(503);
    expect((await user("POST", "/worlds", { displayName: "x" })).status).toBe(
      503,
    );
    expect(failure(await activate(uploaded))).toEqual([409, "DATABASE_LOST"]);

    const { address, id } = uploaded;
    const startEmpty = (lostWorlds: number) =>
      setup("POST", `/${id}/start-empty`, { address, lostWorlds });
    expect(failure(await startEmpty(2))).toEqual([409, "LOST_WORLDS_CHANGED"]);
    expect((await setup("GET", `/${id}`)).body.connection.worlds).toBe(1);
    const started = await startEmpty(1);
    expect(started.body).toMatchObject({
      connection: { state: "active", worlds: 0, check: { ok: true } },
      removedWorldIds: [world],
    });
    await activate(uploaded, { removedWorldIds: [world] });
    expect(failure(await startEmpty(0))).toEqual([409, "DATABASE_NOT_LOST"]);
    expect((await read(world)).status).toBe(404);
    expect(await size(await newWorld())).toBe(300);
  });

  it.each([
    ["D1 says that it was deleted", 503, "UNKNOWN", "DATABASE_UNREACHABLE"],
    ["the Worker has none", 500, "INTERNAL", "DATABASE_UNREACHABLE"],
    ["it refuses a statement", 500, "DATABASE_ERROR", "CONNECTOR_UNREACHABLE"],
  ])(
    "is told apart from a silent connector: %s",
    async (_, status, code, found) => {
      const uploaded = await connect();
      const world = await newWorld();
      const headers = { "X-Wazoo-Connector": "0.1.0" };
      cloud.impostor = () =>
        Response.json({ error: { code, message: "" } }, { status, headers });
      const check = async () =>
        (await setup("GET", `/${uploaded.id}`)).body.connection.check;
      expect(await check()).toEqual({ ok: false, code: found });
      expect(failure(await activate(uploaded))).toEqual([
        502,
        "CONNECTOR_UNREACHABLE",
      ]);
      cloud.impostor = () => new Response("Hello");
      expect(await check()).toEqual({
        ok: false,
        code: "CONNECTOR_UNREACHABLE",
      });
      // The user restored it, so nothing was lost.
      cloud.impostor = undefined;
      expect(await check()).toMatchObject({ ok: true });
      expect((await read(world)).status).toBe(200);
    },
  );

  it("isn't mistaken for the database of another connection", async () => {
    const uploaded = await connect();
    await cloud.theirs
      .prepare("UPDATE wazoo_connection SET id = 'con_other'")
      .run();
    const refused = [409, "DATABASE_MISMATCH"];
    expect(failure(await activate(uploaded))).toEqual(refused);
    const { address, id } = uploaded;
    const empty = { address, lostWorlds: 0 };
    expect(failure(await setup("POST", `/${id}/start-empty`, empty))).toEqual(
      refused,
    );
  });
});

describe("a new database that a setup just connected", () => {
  const state = async () =>
    (await stored("SELECT state FROM connected_databases"))[0].state;

  it("is never read or written before we know that ours is lost", async () => {
    await connect();
    const world = await newWorld();
    await empty(cloud.theirs);
    const requests = [
      () => read(world),
      () => user("POST", `/worlds/${world}/search`, { query: "quokka" }),
      () => user("GET", `/worlds/${world}/export`),
      () =>
        user("POST", `/worlds/${world}/import`, { data: "<a:a> <a:b> 1 ." }),
      () => user("POST", "/worlds", { displayName: "x" }),
    ];
    for (const request of requests) expect((await request()).status).toBe(503);
    const { results } = await cloud.theirs
      .prepare("SELECT name FROM sqlite_master WHERE name = 'quads'")
      .all();
    expect(results).toEqual([]);
  });

  it.each(["connected", "blocked"])(
    "makes a %s connection lost when it is activated",
    async (before) => {
      const uploaded = await connect();
      await newWorld();
      await empty(cloud.theirs);
      await cloud.ours
        .prepare("UPDATE connected_databases SET state = ?")
        .bind(before)
        .run();
      expect(failure(await activate(uploaded))).toEqual([409, "DATABASE_LOST"]);
      expect(await state()).toBe("lost");
    },
  );

  it("is no longer lost when the user restored the old one", async () => {
    const { id } = await connect();
    const world = await newWorld();
    await cloud.theirs
      .prepare("ALTER TABLE wazoo_connection RENAME TO kept")
      .run();
    await setup("GET", `/${id}`);
    expect(await state()).toBe("lost");
    // D1 Time Travel brings the ID back with the facts.
    await cloud.theirs
      .prepare("ALTER TABLE kept RENAME TO wazoo_connection")
      .run();
    const { body } = await setup("GET", `/${id}`);
    expect(body.connection.check).toMatchObject({ ok: true });
    expect(await size(world)).toBe(300);
    await newWorld();
  });
});

describe("start empty", () => {
  const lose = async () => {
    const uploaded = await connect();
    const worlds = [await newWorld(), await newWorld()].sort();
    await empty(cloud.theirs);
    const { address, id } = uploaded;
    const again = async () => {
      const body = { address, lostWorlds: 2 };
      const answer = await setup("POST", `/${id}/start-empty`, body);
      answer.body.removedWorldIds?.sort();
      return answer;
    };
    return { uploaded, worlds, again };
  };

  it.each(["before", "after"])(
    "can be repeated when the connection broke %s the last step",
    async (moment) => {
      const { uploaded, worlds, again } = await lose();
      cloud.around = async (path, send) => {
        if (path === "/v1/write") {
          if (moment === "after") await send();
          throw new TypeError("connection lost");
        }
        return send();
      };
      expect(failure(await again())).toEqual([502, "CONNECTOR_UNREACHABLE"]);
      const create = () => user("POST", "/worlds", { displayName: "x" });
      expect((await create()).status).toBe(503);
      cloud.around = undefined;
      expect((await create()).status).toBe(503);

      const done = await again();
      expect(done.body.removedWorldIds).toEqual(worlds);
      expect(done.body.connection.state).toBe("active");
      const created = await newWorld();
      expect((await again()).body.removedWorldIds).toEqual(worlds);
      expect(await size(created)).toBe(300);

      const { body } = await activate(uploaded, { removedWorldIds: worlds });
      expect(body.connection.removedWorldIds).toEqual([]);
      expect(failure(await again())).toEqual([409, "DATABASE_NOT_LOST"]);
    },
  );

  it("works for a second loss while the first list is unconfirmed", async () => {
    const { uploaded, worlds, again } = await lose();
    await again();
    const created = await newWorld();
    await empty(cloud.theirs);
    const confirm = { removedWorldIds: worlds };
    const refused = failure(await activate(uploaded, confirm));
    expect(refused).toEqual([409, "DATABASE_LOST"]);
    // The number must be right again, since a new world would be given up.
    expect(failure(await again())).toEqual([409, "LOST_WORLDS_CHANGED"]);
    const { address, id } = uploaded;
    const body = { address, lostWorlds: 1 };
    const { removedWorldIds } = (
      await setup("POST", `/${id}/start-empty`, body)
    ).body;
    expect(removedWorldIds.sort()).toEqual([...worlds, created].sort());
    expect(await size(await newWorld())).toBe(300);
  });

  it("stops when someone else took the new database", async () => {
    const { again } = await lose();
    cloud.around = async (path, send) => {
      if (path === "/v1/write") {
        await cloud.theirs.exec(
          "CREATE TABLE wazoo_connection (id TEXT NOT NULL PRIMARY KEY)",
        );
        await cloud.theirs.exec(
          "INSERT INTO wazoo_connection VALUES ('con_x')",
        );
      }
      return send();
    };
    expect(failure(await again())).toEqual([409, "DATABASE_MISMATCH"]);
    expect((await user("POST", "/worlds", {})).status).toBe(503);
  });

  it("isn't undone by a check that started before it", async () => {
    const { uploaded, again } = await lose();
    cloud.around = async (path, send) => {
      const answer = await send();
      if (path === "/v1/read") {
        cloud.around = undefined;
        expect((await again()).status).toBe(200);
      }
      return answer;
    };
    await setup("GET", `/${uploaded.id}`);
    expect(await size(await newWorld())).toBe(300);
  });
});

it("says that an address is old when its key was replaced meanwhile", async () => {
  const old = await connect();
  const next = await upload({ ...PREPARED, replaceKey: true });
  cloud.around = async (_, send) => {
    cloud.around = undefined;
    expect((await activate(next)).status).toBe(200);
    return send();
  };
  expect(failure(await activate(old))).toEqual([400, "INVALID_ADDRESS"]);
});

describe("a deleted account", () => {
  const remove = () => cloud.call("POST", "/admin/namespaces/ns/delete");

  it("has no connections, and gets none", async () => {
    const { id, address } = await connect();
    await newWorld();
    expect((await remove()).status).toBe(200);
    expect((await remove()).status).toBe(200);
    expect((await setup("GET")).body).toEqual({ connections: [] });
    for (const [method, path, body] of [
      ["GET", `/${id}`],
      ["DELETE", `/${id}`],
      ["POST", `/${id}/activate`, { address }],
      ["POST", `/${id}/start-empty`, { address, lostWorlds: 0 }],
    ] as const) {
      expect(failure(await setup(method, path, body))).toEqual([
        404,
        "CONNECTION_NOT_FOUND",
      ]);
    }
    expect(failure(await setup("POST", "", PREPARED))).toEqual([
      410,
      "NAMESPACE_DELETED",
    ]);
    expect(await stored("SELECT * FROM connection_keys")).toEqual([]);
    const worlds = await stored("SELECT state, purge_status FROM worlds");
    expect(worlds).toEqual([{ state: "deleted", purge_status: "purged" }]);
  });

  it("stops an activation that was already running", async () => {
    const uploaded = await upload();
    const { fetch } = globalThis;
    let once = false;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (!once) {
        once = true;
        await remove();
      }
      return fetch(url, init);
    });
    expect(failure(await activate(uploaded))).toEqual([
      410,
      "NAMESPACE_DELETED",
    ]);
    expect(await stored("SELECT * FROM connections")).toEqual([]);
  });
});
