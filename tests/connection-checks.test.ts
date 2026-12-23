import { describe, expect, it, vi } from "vitest";
import { openSigningKey } from "@/lib/connections/keys";
import { kekForVersion } from "@/lib/embeddings/envelope";
import {
  empty,
  failure,
  useCloudflareAccount,
} from "./helpers/cloudflare-account";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const cloud = useCloudflareAccount();
const { setup, upload, activate, connect } = cloud;
const run = (sql: string) => cloud.theirs.prepare(sql).run();
const definition = (name: string) =>
  cloud.theirs
    .prepare("SELECT sql FROM sqlite_master WHERE name = ?")
    .bind(name)
    .first<string>("sql");

/** Creates the engine's tables, by opening a world. */
async function useWorld() {
  const token = "w-token";
  const { status, body } = await cloud.call("POST", "/worlds", {}, token);
  expect(status, JSON.stringify(body)).toBeLessThan(300);
  const path = `/worlds/${body.worldId ?? body.uid ?? body.id}/import`;
  const data = '<urn:s> <urn:p> "quokka" .';
  return () => cloud.call("POST", path, { data }, token);
}

describe("a database that someone else changed", () => {
  /** Replaces a table by one with another definition. */
  const redefine = async (name: string, from: string, to: string) => {
    const sql = (await definition(name)) ?? "";
    expect(sql).toContain(from);
    await run(`DROP TABLE ${name}`);
    await run(sql.replace(from, to));
  };

  it.each<[string, string, () => Promise<unknown>]>([
    ["a table", "notes", () => run("CREATE TABLE notes (a)")],
    ["a view", "v", () => run("CREATE VIEW v AS SELECT * FROM quads")],
    [
      "a trigger",
      "t",
      () =>
        run(
          "CREATE TRIGGER t AFTER INSERT ON quads BEGIN DELETE FROM quads; END",
        ),
    ],
    [
      "a unique index",
      "u",
      () => run("CREATE UNIQUE INDEX u ON quads(world_id, s)"),
    ],
    [
      "another conflict rule",
      "world_versions",
      () =>
        redefine(
          "world_versions",
          "PRIMARY KEY",
          "PRIMARY KEY ON CONFLICT IGNORE",
        ),
    ],
    [
      "a conflict rule of a column",
      "quads",
      () =>
        redefine(
          "quads",
          "s TEXT NOT NULL",
          "s TEXT NOT NULL ON CONFLICT IGNORE",
        ),
    ],
    [
      "a check",
      "quads",
      () =>
        redefine("quads", "o TEXT NOT NULL", "o TEXT NOT NULL CHECK (o > 'a')"),
    ],
    [
      "another default",
      "quads",
      () => redefine("quads", "DEFAULT 0", "DEFAULT 1"),
    ],
    [
      "a changed trigger of ours",
      "chunks_ad",
      async () => {
        await run("DROP TRIGGER chunks_ad");
        await run(
          "CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN SELECT 1; END",
        );
      },
    ],
  ])("is blocked with %s, until it is removed", async (_, name, change) => {
    const uploaded = await connect();
    const write = await useWorld();
    expect((await write()).status).toBe(200);
    await change();
    const { body } = await activate(uploaded);
    expect(body.connection).toMatchObject({
      state: "blocked",
      check: { ok: false, code: "DATABASE_CHANGED", objects: [name] },
    });
    expect((await write()).status).toBe(503);
    // Restored to an earlier moment, with the ID of the storage.
    const { storageId } = body.connection;
    await empty(cloud.theirs);
    await run("CREATE TABLE wazoo_connection (id TEXT NOT NULL PRIMARY KEY)");
    await run(`INSERT INTO wazoo_connection VALUES ('${storageId}')`);
    expect((await activate(uploaded)).body.connection.state).toBe("active");
    expect((await write()).status).toBe(200);
  });

  it("accepts what older versions of ours created", async () => {
    const uploaded = await connect();
    await run(
      `CREATE TABLE  "quads" (world_id TEXT NOT NULL, quad_id TEXT, s TEXT, s_type TEXT NOT NULL,
         p TEXT NOT NULL, o TEXT NOT NULL, o_type TEXT NOT NULL, o_datatype TEXT, o_lang TEXT,
         g TEXT NOT NULL, g_type TEXT NOT NULL, derived INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (world_id, quad_id))`,
    );
    await run("ALTER TABLE quads ADD COLUMN o_direction TEXT");
    const { body } = await activate(uploaded);
    expect(body.connection.check).toMatchObject({ ok: true });
  });

  it("can't hide something under the names that are never compared", async () => {
    await connect();
    for (const name of ["sqlite_x", "_cf_x"]) {
      await expect(run(`CREATE TABLE ${name} (a)`)).rejects.toThrow();
    }
  });
});

describe("a connector that isn't trusted yet", () => {
  it.each([
    "http://WORKER.example.workers.dev",
    "https://WORKER.example.workers.dev/",
    "https://WORKER.example.workers.dev:8443",
    "https://WORKER.example.workers.dev?a",
    "https://user@WORKER.example.workers.dev",
    "https://WORKER.example.workers.dev.evil.com",
    "https://WORKER.workers.dev",
    "https://WORKER.a.b.workers.dev",
    "https://WORKER@evil.com/.example.workers.dev",
    "https://another.example.workers.dev",
    "https://127.0.0.1",
  ])("isn't asked at the address %s", async (address) => {
    const { id, worker } = await upload();
    const asked = vi.fn(() => new Response());
    cloud.impostor = asked;
    const changed = { id, address: address.replace("WORKER", worker) };
    expect(failure(await activate(changed))).toEqual([400, "INVALID_ADDRESS"]);
    expect(asked).not.toHaveBeenCalled();
  });

  const headers = { "X-Wazoo-Connector": "1" };
  it.each<[string, string, () => Response]>([
    [
      "a redirect",
      "CONNECTOR_UNREACHABLE",
      () => Response.redirect("https://example.com", 307),
    ],
    ["another page", "CONNECTOR_UNREACHABLE", () => new Response("Hello")],
    ["no JSON", "CONNECTOR_UNREACHABLE", () => new Response("Hi", { headers })],
    [
      "a large answer",
      "CONNECTOR_UNREACHABLE",
      () => Response.json({ protocol: 1, a: "x".repeat(20_000) }, { headers }),
    ],
    [
      "another protocol",
      "CONNECTOR_UNSUPPORTED",
      () => Response.json({ protocol: 2, version: "2.0.0" }, { headers }),
    ],
    [
      "Cloudflare's daily limit",
      "DAILY_LIMIT",
      () => new Response("error code: 1027", { status: 429 }),
    ],
  ])("is refused with %s", async (_, code, answer) => {
    const uploaded = await upload();
    cloud.impostor = answer;
    expect(failure(await activate(uploaded))).toEqual([502, code]);
    const { body } = await setup("GET", `/${uploaded.id}`);
    expect(body.connection.state).toBe("prepared");
  });

  it("is refused when it has another key", async () => {
    const uploaded = await upload();
    cloud.workers.set(uploaded.worker, '{"k9":"AAAA"}');
    expect(failure(await activate(uploaded))).toEqual([
      502,
      "CONNECTOR_REFUSED",
    ]);
  });
});

describe("the secret that protects stored keys", () => {
  it("opens a private key only where it belongs", async () => {
    const { id } = await upload();
    const [row] = (
      await cloud.ours.prepare("SELECT * FROM connection_keys").all<any>()
    ).results;
    const own = { namespace: "ns", connection_id: id, key_id: row.key_id };
    expect(await openSigningKey(cloud.env, own, row)).not.toBeNull();
    for (const other of [
      { ...own, namespace: "ns2" },
      { ...own, connection_id: "c" },
      { ...own, key_id: "k2" },
    ]) {
      expect(await openSigningKey(cloud.env, other, row)).toBeNull();
    }
    expect(await kekForVersion(cloud.env, 2, "connection")).toBeNull();
  });

  it("can be replaced: a key in use is sealed again with the new one", async () => {
    await connect();
    const write = await useWorld();
    cloud.env = {
      ...cloud.env,
      // A new isolate, after the second secret was added.
      DB: Object.create(cloud.env.DB),
      EMBEDDING_KEK_V2: btoa("2".repeat(32)),
    };
    expect((await write()).status).toBe(200);
    const versions = await cloud.ours
      .prepare("SELECT kek_version FROM connection_keys")
      .all();
    expect(versions.results).toEqual([{ kek_version: 2 }]);
    cloud.env = {
      ...cloud.env,
      DB: Object.create(cloud.env.DB),
      EMBEDDING_KEK_V1: undefined,
    };
    expect((await write()).status).toBe(200);
  });
});
