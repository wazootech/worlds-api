import { beforeEach, expect, it, vi } from "vitest";
import type { Env } from "@/env";
import {
  addApiKey,
  db,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

const STATE = {
  suspend: "UPDATE worlds SET state = 'suspended'",
  resume: "UPDATE worlds SET state = 'active'",
};
const run = (sql: string) => db.raw.exec(sql);
const worlds = () =>
  db.raw.prepare("SELECT world_id, state, display_name FROM worlds").all();
const GONE = [{ world_id: WORLD_A, state: "deleted", display_name: WORLD_A }];

/** An env that runs `other` once, just before the statement with `sql` runs. */
function envWith(sql: string, other: () => Promise<unknown>) {
  let pending = true;
  type Statement = ReturnType<typeof db.prepare>;
  const wrap = (statement: Statement): Statement => {
    const first =
      (method: "all" | "first" | "run") =>
      async (...args: unknown[]) => {
        if (pending) {
          pending = false;
          await other();
        }
        return statement[method](...args);
      };
    return {
      ...statement,
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      all: first("all"),
      first: first("first"),
      run: first("run"),
    };
  };
  const prepare = (text: string) =>
    text.includes(sql) ? wrap(db.prepare(text)) : db.prepare(text);
  const env = makeEnv({ DB: { ...db, prepare } as unknown as Env["DB"] });
  return { env, ran: () => !pending };
}

const post = (env: Env, path: string) =>
  http(env, "admin-key", path, { method: "POST" });
const deleteAccount = async () =>
  post(makeEnv(), "/admin/namespaces/ns-1/delete");

beforeEach(() => run("UPDATE worlds SET display_name = 'Quokka Ltd'"));

it("refuses a restore when the account is deleted just before it", async () => {
  run(`UPDATE worlds SET state = 'deleted', purge_status = 'pending',
    expire_time = '2099-01-01T00:00:00.000Z'`);
  const { env, ran } = envWith(STATE.resume, deleteAccount);
  const response = await post(env, `/worlds/${WORLD_A}/undelete`);
  expect(ran()).toBe(true);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: {
      code: "WORLD_RESTORE_BLOCKED",
      message: expect.stringContaining("account of this world was deleted"),
    },
  });
  expect(worlds()).toEqual(GONE);
});

it("refuses a restore while the account is being deleted", async () => {
  // Its worlds are marked by then, and the rest of the deletion is still to come.
  let status = 0;
  const { env, ran } = envWith("UPDATE api_keys SET revoked_at", async () => {
    const restore = await post(makeEnv(), `/worlds/${WORLD_A}/undelete`);
    status = restore.status;
  });
  const deletion = await post(env, "/admin/namespaces/ns-1/delete");
  expect(ran()).toBe(true);
  expect(status).toBe(409);
  expect(await deletion.json()).toMatchObject({ deletedWorlds: 1 });
  expect(worlds()).toEqual(GONE);
});

it.each(["suspend", "resume"] as const)(
  "a %s does not bring back a world of an account deleted just before",
  async (action) => {
    const { env, ran } = envWith(STATE[action], deleteAccount);
    const response = await post(env, `/worlds/${WORLD_A}/${action}`);
    expect(ran()).toBe(true);
    expect(response.status).toBe(404);
    expect(worlds()).toEqual(GONE);
  },
);

it("a new name does not reach a world of an account deleted just before", async () => {
  const { env, ran } = envWith("UPDATE worlds SET display_name", deleteAccount);
  const response = await http(env, "admin-key", `/worlds/${WORLD_A}`, {
    method: "PATCH",
    body: JSON.stringify({ displayName: "Quokka Inc" }),
  });
  expect(ran()).toBe(true);
  expect(response.status).toBe(404);
  expect(worlds()).toEqual(GONE);
});

it("creates no world in an account deleted just before", async () => {
  await addApiKey("new-key", "ns-1", ["data:write"]);
  const { env, ran } = envWith("INSERT INTO worlds", deleteAccount);
  const response = await http(env, "new-key", "/worlds", {
    method: "POST",
    body: JSON.stringify({ displayName: "Quokka Inc" }),
  });
  expect(ran()).toBe(true);
  expect(response.status).toBe(403);
  expect(worlds()).toEqual(GONE);
});
