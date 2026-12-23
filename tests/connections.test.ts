import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runPurgeSweep } from "@/lib/purge";
import { clearSdkCache } from "@/lib/world-db";
import {
  ACCOUNT,
  failure,
  OTHER,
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

describe("prepare", () => {
  it("refuses before it creates anything when the secret is missing", async () => {
    for (const EMBEDDING_KEK_V1 of [undefined, "too short"]) {
      cloud.env = { ...cloud.env, EMBEDDING_KEK_V1 };
      expect(failure(await setup("POST", "", PREPARED))).toEqual([
        503,
        "CONNECTIONS_NOT_CONFIGURED",
      ]);
    }
    expect(await stored("SELECT * FROM connections")).toEqual([]);
    expect(await stored("SELECT * FROM connected_databases")).toEqual([]);
  });

  it("returns the same names and keys again, also at the same time", async () => {
    const answers = await Promise.all(
      Array.from({ length: 5 }, () => setup("POST", "", PREPARED)),
    );
    const [{ body }] = answers;
    for (const answer of answers) expect(answer.body).toEqual(body);
    expect(body.connection).toMatchObject({ state: "prepared", worlds: 0 });
    expect(Object.keys(JSON.parse(body.keys))).toHaveLength(1);
    expect(createHash("sha256").update(body.worker.content).digest("hex")).toBe(
      body.worker.sha256,
    );
    expect(await stored("SELECT * FROM connections")).toHaveLength(1);
    expect(await stored("SELECT * FROM connection_keys")).toHaveLength(1);
  });

  it("never returns or stores a private key as it is", async () => {
    const { body } = await setup("POST", "", PREPARED);
    const [key] = await stored("SELECT * FROM connection_keys");
    expect(key.kek_version).toBe(1);
    expect(JSON.stringify(body)).not.toContain(key.ciphertext);
    expect(Object.keys(body)).toEqual([
      "connection",
      "name",
      "workerName",
      "keys",
      "worker",
    ]);
  });

  it("allows one account at a time", async () => {
    const { id } = await upload();
    const refused = [409, "CONNECTION_EXISTS"];
    expect(failure(await setup("POST", "", OTHER))).toEqual(refused);
    expect((await setup("DELETE", `/${id}`)).body.connection.state).toBe(
      "disconnected",
    );
    expect((await setup("POST", "", OTHER)).status).toBe(200);
    expect(failure(await setup("POST", "", PREPARED))).toEqual(refused);
    expect((await setup("GET")).body.connections).toHaveLength(2);
  });

  it("is for the platform only", async () => {
    const path = "/admin/namespaces/ns/connections";
    expect((await user("GET", path)).status).toBe(403);
    expect((await user("POST", path, PREPARED)).status).toBe(403);
  });
});

describe("a connection in use", () => {
  it("holds the new worlds, and our database none of their facts", async () => {
    const { id } = await connect();
    const world = await newWorld();
    expect(await size(world)).toBe(300);
    const found = await user("POST", `/worlds/${world}/search`, {
      query: "quokka",
    });
    expect(found.body.results.length).toBeGreaterThan(0);
    expect(
      await stored("SELECT name FROM sqlite_master WHERE name = 'quads'"),
    ).toEqual([]);
    const { body } = await setup("GET", `/${id}`);
    expect(body.connection).toMatchObject({
      state: "active",
      cloudflareAccountId: ACCOUNT,
      worlds: 1,
      vectors: false,
      oldWorkers: [],
      check: { ok: true },
    });
  });

  it("allows everything that we ever create in its database", async () => {
    const { id } = await connect();
    const world = await newWorld();
    for (const table of ["world_provenance", "world_inference"]) {
      await cloud.ours
        .prepare(
          `INSERT INTO ${table} (world_id, enabled, update_time) VALUES (?, 1, '')`,
        )
        .bind(world)
        .run();
    }
    clearSdkCache();
    const data = "<urn:a> <urn:b> <urn:c> .";
    const imported = await user("POST", `/worlds/${world}/import`, { data });
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    // An index of the purge, too.
    await cloud.call("DELETE", `/worlds/${world}`);
    await cloud.ours
      .prepare("UPDATE worlds SET expire_time = '2020-01-01'")
      .run();
    expect(await runPurgeSweep(cloud.env)).toEqual({ purged: 1, failed: 0 });
    const names = await cloud.theirs
      .prepare("SELECT name FROM sqlite_master")
      .all<{ name: string }>();
    expect(names.results.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        "idx_chunks_world_quad",
        "wazoo_requests",
        "provenance",
      ]),
    );
    const { body } = await setup("GET", `/${id}`);
    expect(body.connection.check).toMatchObject({ ok: true });
  });

  it("gets a new key without a break, and lists the old Worker", async () => {
    const old = await connect();
    const world = await newWorld();
    const next = await upload({ ...PREPARED, replaceKey: true });
    expect(next.id).toBe(old.id);
    expect(next.worker).not.toBe(old.worker);
    expect(await upload({ ...PREPARED, replaceKey: true })).toEqual(next);
    expect(await size(world)).toBe(300);

    const active = await activate(next);
    expect(active.body.connection.oldWorkers).toEqual([old.worker]);
    const keys =
      "SELECT ciphertext, iv FROM connection_keys WHERE state = 'old'";
    expect(await stored(keys)).toEqual([{ ciphertext: null, iv: null }]);
    expect(failure(await activate(old))).toEqual([400, "INVALID_ADDRESS"]);

    // It doesn't answer any more, which doesn't mean that it is gone.
    cloud.workers.delete(old.worker);
    expect(await size(world)).toBe(300);
    const again = await activate(next, { deletedWorkers: ["another"] });
    expect(again.body.connection.oldWorkers).toEqual([old.worker]);
    const done = await activate(next, { deletedWorkers: [old.worker] });
    expect(done.body.connection.oldWorkers).toEqual([]);
  });

  it("keeps its worlds when it is disconnected and connected again", async () => {
    const first = await connect();
    const world = await newWorld();
    const { body } = await setup("DELETE", `/${first.id}`);
    expect(body.connection).toMatchObject({
      state: "disconnected",
      worlds: 1,
      oldWorkers: [first.worker],
    });
    const erased = await stored(
      "SELECT public_key, ciphertext FROM connection_keys",
    );
    expect(erased).toEqual([{ public_key: "", ciphertext: null }]);
    expect((await setup("DELETE", `/${first.id}`)).status).toBe(200);
    expect((await read(world)).status).toBe(503);
    expect(failure(await setup("POST", "", OTHER))).toEqual([
      409,
      "WORLDS_IN_OTHER_ACCOUNT",
    ]);
    const second = await upload();
    expect([second.id === first.id, second.worker === first.worker]).toEqual([
      true,
      false,
    ]);
    expect((await activate(second)).status).toBe(200);
    expect(await size(world)).toBe(300);
  });
});
