import { beforeEach, describe, expect, it, vi } from "vitest";
import { ensureControlPlaneSchema } from "@/lib/d1-schema";
import { useCloudflareAccount } from "./helpers/cloudflare-account";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const cloud = useCloudflareAccount();
const { call, user, newWorld, size, setup } = cloud;

const OURS = [
  "connected_databases",
  "connections",
  "connection_keys",
  "given_up_worlds",
  "deleted_namespaces",
];
/** What a restore to an earlier moment leaves, while this isolate goes on. */
async function restoreToBefore(tables: string[], columns: string[] = []) {
  await ensureControlPlaneSchema(cloud.ours);
  for (const table of tables) {
    await cloud.ours.prepare(`DROP TABLE ${table}`).run();
  }
  for (const column of columns) {
    await cloud.ours.prepare(`ALTER TABLE worlds DROP COLUMN ${column}`).run();
  }
}

beforeEach(() => {
  vi.spyOn(console, "error").mockReset();
});

describe("after our database was restored to an earlier moment", () => {
  it.each<[string, string[], string[]]>([
    ["the connections", OURS.slice(1), ["storage_id"]],
    ["connected databases", OURS, ["storage_id", "database_id"]],
  ])("before %s, users go on at once", async (_, tables, columns) => {
    const world = await newWorld();
    const requests = [
      () => user("POST", "/worlds", {}),
      () => user("POST", `/worlds/${world}/search`, { query: "a" }),
      () =>
        user("POST", `/worlds/${world}/import`, {
          data: "<urn:x> <urn:q> <urn:y> .",
        }),
      () => user("GET", `/worlds/${world}/export`),
      () => user("DELETE", `/worlds/${world}`),
      () => call("POST", `/worlds/${world}/undelete`),
      () => setup("GET"),
      () => call("POST", "/admin/namespaces/other/delete"),
    ];
    for (const request of requests) {
      await restoreToBefore(tables, columns);
      const { status, body } = await request();
      expect(status, JSON.stringify(body)).toBeLessThan(300);
    }
    await restoreToBefore(tables, columns);
    expect(await size(world)).toBe(300);
  });

  it("a connected world can be suspended at once", async () => {
    const world = await newWorld();
    await cloud.ours
      .prepare("UPDATE worlds SET database_id = 'con_a' WHERE world_id = ?")
      .bind(world)
      .run();
    await restoreToBefore(OURS.slice(1), ["storage_id"]);
    const { status, body } = await call("POST", `/worlds/${world}/suspend`);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ state: "suspended" });
  });

  it("logs one error for each repair, whoever starts it", async () => {
    const world = await newWorld();
    const repairs = () =>
      vi
        .mocked(console.error)
        .mock.calls.filter(([text]) => /schema was incomplete/.test(text));
    await user("GET", `/worlds/${world}/export`);
    expect(repairs()).toEqual([]);
    await restoreToBefore(OURS.slice(1), ["storage_id"]);
    await user("GET", `/worlds/${world}/export`);
    expect(repairs()).toHaveLength(1);
    await restoreToBefore(["connections"]);
    vi.useFakeTimers({ toFake: ["Date"] });
    later();
    await call("GET", "/ready");
    vi.useRealTimers();
    expect(repairs()).toHaveLength(2);
    expect(String(repairs()[1][1].error)).toContain("connections");
  });
});

const ready = async () => (await call("GET", "/ready")).status;
/** Long enough for /ready to repair again. */
let clock = Date.now();
const later = () => vi.setSystemTime((clock += 61_000));

describe("/ready", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    later();
    return () => vi.useRealTimers();
  });

  it.each(OURS)("notices that %s is missing, and repairs it", async (table) => {
    expect(await ready()).toBe(200);
    await restoreToBefore([table]);
    expect([await ready(), await ready()]).toEqual([503, 200]);
  });

  it("repairs at most once a minute", async () => {
    await restoreToBefore(["connections"]);
    expect([await ready(), await ready()]).toEqual([503, 200]);
    await restoreToBefore(["connections"]);
    expect([await ready(), await ready()]).toEqual([503, 503]);
    later();
    expect([await ready(), await ready()]).toEqual([503, 200]);
  });

  it("changes nothing after any other failure", async () => {
    expect(await ready()).toBe(200);
    const asked: string[] = [];
    const { prepare } = cloud.env.DB;
    const overloaded =
      "D1_ERROR: D1 DB is overloaded. Too many requests queued.";
    cloud.env.DB = Object.create(cloud.env.DB, {
      prepare: {
        value: (sql: string) => {
          asked.push(sql);
          if (sql.startsWith("PRAGMA")) throw new Error(overloaded);
          return prepare(sql);
        },
      },
    });
    expect([await ready(), await ready()]).toEqual([503, 503]);
    expect(asked.filter((sql) => /CREATE|ALTER/.test(sql))).toEqual([]);
  });
});
