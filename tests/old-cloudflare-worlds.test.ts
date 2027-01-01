import { beforeEach, expect, it } from "vitest";
import {
  assertControlPlaneSchema,
  ensureControlPlaneSchema,
} from "@/lib/d1-schema";
import {
  db,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson, type ErrorBody } from "./helpers/json";

// What a database from before worlds-api#331 was rolled back may still hold:
// deleted worlds of users' own Cloudflare accounts, and their connections.
useCleanupHarness();

const OLD_TABLES = ["connections", "connection_keys", "given_up_worlds"];

const send = (method: string, path: string) =>
  http(makeEnv(), "admin-key", path, { method });
const read = (sql: string) => db.raw.prepare(sql).all();

beforeEach(() => {
  db.raw.exec(
    "CREATE TABLE IF NOT EXISTS connections (connection_id TEXT PRIMARY KEY, namespace TEXT NOT NULL)",
  );
  db.raw.exec(
    "CREATE TABLE IF NOT EXISTS connection_keys (connection_id TEXT NOT NULL)",
  );
  db.raw.exec(
    "CREATE TABLE IF NOT EXISTS given_up_worlds (connection_id TEXT NOT NULL)",
  );
  for (const table of OLD_TABLES) db.raw.exec(`DELETE FROM ${table}`);
  db.raw.exec(
    `UPDATE worlds SET database_id = 'con_a', state = 'deleted', purge_status = 'pending',
       delete_time = '2026-12-01T00:00:00.000Z', expire_time = '2099-01-01T00:00:00.000Z'`,
  );
});

it("does not restore such a world, which would come back empty", async () => {
  const res = await send("POST", `/worlds/${WORLD_A}/undelete`);
  expect(res.status).toBe(409);
  const { error } = await readJson<ErrorBody>(res);
  expect(error.code).toBe("WORLD_RESTORE_BLOCKED");
  expect(read("SELECT state FROM worlds")).toEqual([{ state: "deleted" }]);
});

it("purges such a world once it has expired", async () => {
  db.raw.exec("UPDATE worlds SET expire_time = '2026-12-31T00:00:00.000Z'");
  const res = await send("POST", "/admin/purge");
  expect(await readJson(res)).toEqual({ purged: 1, failed: 0 });
  expect(read("SELECT purge_status FROM worlds")).toEqual([
    { purge_status: "purged" },
  ]);
});

it("erases a deleted account's connections and their keys", async () => {
  for (const [id, namespace] of [
    ["con_a", "ns-1"],
    ["con_b", "ns-2"],
  ]) {
    db.raw.exec(`INSERT INTO connections VALUES ('${id}', '${namespace}')`);
    db.raw.exec(`INSERT INTO connection_keys VALUES ('${id}')`);
    db.raw.exec(`INSERT INTO given_up_worlds VALUES ('${id}')`);
  }
  const res = await send("POST", "/admin/namespaces/ns-1/delete");
  expect(res.status).toBe(200);
  for (const table of OLD_TABLES) {
    expect(read(`SELECT connection_id FROM ${table}`)).toEqual([
      { connection_id: "con_b" },
    ]);
  }
});

it("sets up a database that still has the old tables and columns", async () => {
  db.raw.exec("ALTER TABLE worlds ADD COLUMN storage_id TEXT");
  const d1 = db as unknown as Parameters<typeof ensureControlPlaneSchema>[0];
  await ensureControlPlaneSchema(d1);
  await assertControlPlaneSchema(d1);
});
