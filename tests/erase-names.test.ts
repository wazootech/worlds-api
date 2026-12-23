import { describe, expect, it, vi } from "vitest";
import { setCredential } from "@/lib/embeddings/store";
import { runPurgeSweep } from "@/lib/purge";
import {
  addApiKey,
  addWorld,
  db,
  http,
  makeEnv,
  SECRET_KEY,
  useCleanupHarness,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

const NAME = "Quokka Ltd";
const OTHER = "w_00000000000000000000000003";
const PURGED = "w_00000000000000000000000004";
const read = (sql: string) => db.raw.prepare(sql).all();
const run = (sql: string) => db.raw.exec(sql);
const names = () =>
  Object.fromEntries(
    (
      read("SELECT world_id, display_name FROM worlds") as Array<{
        world_id: string;
        display_name: string;
      }>
    ).map((row) => [row.world_id, row.display_name]),
  );
const name = (...worlds: string[]) => {
  for (const world of worlds) {
    run(
      `UPDATE worlds SET display_name = '${NAME}' WHERE world_id = '${world}'`,
    );
  }
};

/** Deletes a world, whose restore time ends at `until`. */
const remove = (world: string, until: string) =>
  run(`UPDATE worlds SET state = 'deleted', purge_status = 'pending',
    expire_time = '${until}' WHERE world_id = '${world}'`);

describe("the purge", () => {
  it("erases the world's name, but not before its time", async () => {
    const env = makeEnv();
    await addWorld(WORLD_B, "ns-1");
    await addWorld(OTHER, "ns-1");
    name(WORLD_A, WORLD_B, OTHER);
    remove(WORLD_A, "2000-01-01T00:00:00.000Z");
    remove(WORLD_B, "2099-01-01T00:00:00.000Z");
    expect(await runPurgeSweep(env)).toEqual({ purged: 1, failed: 0 });
    expect(names()).toEqual({
      [WORLD_A]: WORLD_A,
      [WORLD_B]: NAME,
      [OTHER]: NAME,
    });
  });

  it("leaves a world alone that was restored at the last moment", async () => {
    const env = makeEnv();
    name(WORLD_A);
    remove(WORLD_A, "2000-01-01T00:00:00.000Z");
    // The last step before the world is marked purged.
    run(`CREATE TRIGGER restore AFTER DELETE ON world_embedding_state BEGIN
      UPDATE worlds SET state = 'active', purge_status = 'none'; END`);
    run(`INSERT OR REPLACE INTO world_embedding_state (world_id, state, model, update_time)
      VALUES ('${WORLD_A}', 'ready', 'm', '')`);
    expect(await runPurgeSweep(env)).toEqual({ purged: 0, failed: 0 });
    expect(names()).toEqual({ [WORLD_A]: NAME });
    expect(read("SELECT purge_status FROM worlds")).toEqual([
      { purge_status: "none" },
    ]);
  });

  it("leaves worlds alone that were purged before", async () => {
    const env = makeEnv();
    name(WORLD_A);
    remove(WORLD_A, "2000-01-01T00:00:00.000Z");
    run("UPDATE worlds SET purge_status = 'purged', purged_at = '2000-01-01'");
    expect(await runPurgeSweep(env)).toEqual({ purged: 0, failed: 0 });
    expect(names()).toEqual({ [WORLD_A]: NAME });
  });
});

it("nobody can restore a world of a deleted account", async () => {
  const env = makeEnv();
  await addWorld(OTHER, "ns-2");
  remove(OTHER, "2099-01-01T00:00:00.000Z");
  const post = (path: string) =>
    http(env, "admin-key", path, { method: "POST" });
  expect((await post("/admin/namespaces/ns-1/delete")).status).toBe(200);
  const refused = await post(`/worlds/${WORLD_A}/undelete`);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    error: {
      code: "WORLD_RESTORE_BLOCKED",
      message: expect.stringContaining("account of this world was deleted"),
    },
  });
  expect(
    read(`SELECT state FROM worlds WHERE world_id = '${WORLD_A}'`),
  ).toEqual([{ state: "deleted" }]);
  expect((await post(`/worlds/${OTHER}/undelete`)).status).toBe(200);
});

it("a deleted account loses its names and its provider key's traces at once", async () => {
  const env = makeEnv();
  await addWorld(WORLD_B, "ns-1");
  await addWorld(PURGED, "ns-1");
  await addWorld(OTHER, "ns-2");
  name(WORLD_A, WORLD_B, PURGED, OTHER);
  remove(WORLD_B, "2099-01-01T00:00:00.000Z");
  remove(PURGED, "2000-01-01T00:00:00.000Z");
  run(`UPDATE worlds SET purge_status = 'purged' WHERE world_id = '${PURGED}'`);
  run("DELETE FROM api_keys");
  run("DELETE FROM embedding_credentials");
  for (const namespace of ["ns-1", "ns-2"]) {
    await addApiKey(`key of ${namespace}`, namespace, ["data:read"]);
    await setCredential(env, namespace, "openai", SECRET_KEY);
  }
  run(`UPDATE api_keys SET name = '${NAME}'`);

  const path = "/admin/namespaces/ns-1/delete";
  const { status } = await http(env, "admin-key", path, { method: "POST" });
  expect(status).toBe(200);

  expect(names()).toEqual({
    [WORLD_A]: WORLD_A,
    [WORLD_B]: WORLD_B,
    [PURGED]: PURGED,
    [OTHER]: NAME,
  });
  expect(read("SELECT namespace, name FROM api_keys ORDER BY 1")).toEqual([
    { namespace: "ns-1", name: "" },
    { namespace: "ns-2", name: NAME },
  ]);
  expect(
    read(
      "SELECT namespace, last4, fingerprint != '' AS known FROM embedding_credentials ORDER BY 1",
    ),
  ).toEqual([
    { namespace: "ns-1", last4: "", known: 0 },
    { namespace: "ns-2", last4: SECRET_KEY.slice(-4), known: 1 },
  ]);
});
