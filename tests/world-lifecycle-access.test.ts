import { beforeEach, expect, it } from "vitest";
import app from "@/app";
import { localAccess } from "@/lib/auth";
import {
  addWorld,
  db,
  executionCtx,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";

useCleanupHarness();

const LOCAL_WORLD = "w_00000000000000000000000009";
const stateOf = (worldId = WORLD_A) =>
  (
    db.raw
      .prepare("SELECT state FROM worlds WHERE world_id = ?")
      .get(worldId) as { state: string }
  ).state;
const setState = (state: string) =>
  db.raw
    .prepare("UPDATE worlds SET state = ? WHERE world_id = ?")
    .run(state, WORLD_A);
const post = (token: string, action: string) =>
  http(makeEnv(), token, `/worlds/${WORLD_A}/${action}`, { method: "POST" });

beforeEach(() => setState("active"));

it.each([
  ["undelete", "deleted", "active"],
  ["resume", "suspended", "active"],
  ["suspend", "active", "suspended"],
])("allows %s with the admin key only", async (action, before, after) => {
  setState(before);
  expect((await post("w-token", action)).status).toBe(403);
  expect(stateOf()).toBe(before);
  expect((await post("admin-key", action)).status).toBe(200);
  expect(stateOf()).toBe(after);
});

it("still lets a key delete its world", async () => {
  const path = `/worlds/${WORLD_A}`;
  const deleted = await http(makeEnv(), "w-token", path, { method: "DELETE" });
  expect(deleted.status).toBe(204);
  expect(stateOf()).toBe("deleted");
});

it("lets a local server, which has no admin key, do all of them", async () => {
  await addWorld(LOCAL_WORLD, "local");
  const env = { ...makeEnv(), [localAccess]: true };
  const send = (method: string, action = "") =>
    app.request(
      `/worlds/${LOCAL_WORLD}${action}`,
      { method },
      env as unknown as Record<string, unknown>,
      executionCtx,
    );
  expect((await send("POST", "/suspend")).status).toBe(200);
  expect((await send("POST", "/resume")).status).toBe(200);
  expect((await send("DELETE")).status).toBe(204);
  expect((await send("POST", "/undelete")).status).toBe(200);
  expect(stateOf(LOCAL_WORLD)).toBe("active");
});
