import { expect, it, vi } from "vitest";
import {
  db,
  http,
  makeEnv,
  useCleanupHarness,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });
useCleanupHarness();

/** Each test has an admin key of its own, since the limits outlive a test. */
function platform(key: string) {
  // The first request comes on top of the burst, so a budget has 3.
  const env = makeEnv({
    WORLDS_API_ADMIN_KEY: key,
    RATE_LIMIT_RPM: "1",
    RATE_LIMIT_BURST: "2",
  });
  const ask = (path: string, method = "GET", body?: string, token = key) =>
    http(env, token, path, { method, body });
  const status = async (...args: Parameters<typeof ask>) =>
    (await ask(...args)).status;
  return {
    status,
    create: (namespace: unknown, token?: string) =>
      ask("/api-keys", "POST", JSON.stringify({ namespace }), token),
    list: (namespace: string) => status(`/api-keys?namespace=${namespace}`),
    revoke: (id: string) => status(`/api-keys/${id}`, "DELETE"),
    other: () => status("/admin/database-size"),
  };
}
const idOf = async (res: Response) =>
  ((await readJson(res)) as { uid: string }).uid;

it("lets one user use up a budget without blocking the others", async () => {
  const { create, list, revoke, other } = platform("keys-many");
  const { uid } = (await readJson(await create("u2"))) as { uid: string };
  for (const user of ["u1", "u3"]) {
    for (let n = 0; n < 3; n++) {
      expect((await create(user)).status).toBe(201);
    }
    expect((await create(user)).status).toBe(429);
  }
  expect(await list("u2")).toBe(200);
  expect(await revoke(uid)).toBe(204);
  // Creating worlds has the budget of the key, still whole.
  for (let n = 0; n < 3; n++) expect(await other()).not.toBe(429);
  expect(await other()).toBe(429);
  expect((await create("u4")).status).toBe(201);
});

it("counts what one user creates, lists and revokes together", async () => {
  const { create, list, revoke } = platform("keys-one");
  const id = await idOf(await create("u1"));
  expect(await list("u1")).toBe(200);
  expect(await revoke(id)).toBe(204);
  // Also with a key that is revoked already.
  expect(await revoke(id)).toBe(429);
  expect(await list("u1")).toBe(429);
  expect((await create("u1")).status).toBe(429);
});

it("counts a call without a known namespace with the other calls", async () => {
  const { status, create, list, revoke, other } = platform("keys-unknown");
  expect(await revoke("unknown-1")).toBe(404);
  expect((await create(7)).status).toBe(400);
  expect(await status("/api-keys", "POST", "{")).toBe(400);
  expect(await revoke("unknown-2")).toBe(429);
  expect((await create("")).status).toBe(429);
  expect(await list("")).toBe(429);
  expect(await status("/api-keys")).toBe(429);
  expect(await status("/api-keys", "POST", "null")).toBe(429);
  expect(await status("/api-keys/a/b", "DELETE")).toBe(429);
  expect(await status("/x/api-keys?namespace=u1")).toBe(429);
  expect(await status("/api-keysx?namespace=u1")).toBe(429);
  expect(await other()).toBe(429);
  expect((await create("u1")).status).toBe(201);
});

it("gives a key that isn't the admin key one budget, and reads nothing for it", async () => {
  const { create, status } = platform("keys-others");
  const prepare = vi.spyOn(db, "prepare");
  const token = "not-the-admin-key";
  for (const user of ["u1", "u2", "u3"]) {
    expect((await create(user, token)).status).toBe(403);
  }
  prepare.mockClear();
  expect((await create("u4", token)).status).toBe(429);
  expect(await status("/api-keys/some-id", "DELETE", undefined, token)).toBe(
    429,
  );
  expect(prepare).not.toHaveBeenCalled();
  const other = status("/admin/database-size", "GET", undefined, token);
  expect(await other).toBe(429);
});
