import { beforeEach, expect, it, vi } from "vitest";
import { ALL_USERS_LIMIT } from "@/lib/abuse";
import {
  addWorld,
  db,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });
const UNKNOWN = "w_00000000000000000000000007";
useCleanupHarness();
beforeEach(() => addWorld(WORLD_B, "ns-2"));

/** Each test has an admin key of its own, since the limits outlive a test. */
function platform(key: string) {
  // The first request comes on top of the burst, so a budget has 3.
  const env = makeEnv({
    WORLDS_API_ADMIN_KEY: key,
    RATE_LIMIT_RPM: "1",
    RATE_LIMIT_BURST: "2",
  });
  return async (call: string, token = key) => {
    const [method, path] = call.split(" ");
    const body = method === "GET" ? undefined : "{}";
    return (await http(env, token, path!, { method, body })).status;
  };
}

/** Calls of the platform for one user: some name the user, others a world. */
const calls = (namespace: string, world: string) => [
  `GET /worlds/${world}`,
  `PATCH /worlds/${world}`,
  `GET /worlds/${world}/usage`,
  `POST /worlds/${world}/resume`,
  `DELETE /worlds/${world}`,
  `POST /worlds/${world}/undelete`,
  `GET /admin/namespaces/${namespace}/usage`,
  `GET /admin/namespaces/${namespace}/write-budget`,
  `PUT /admin/namespaces/${namespace}/storage-limit`,
  `GET /namespaces/${namespace}/embedding-providers`,
  `DELETE /namespaces/${namespace}/embedding-providers/openai`,
  `POST /admin/namespaces/${namespace}/delete`,
];

it("counts the calls for one user together, and not for another user", async () => {
  for (const [n, call] of calls("ns-1", WORLD_A).entries()) {
    const ask = platform(`admin-user-${n}`);
    for (let i = 0; i < 3; i++) expect(await ask(call)).not.toBe(429);
    expect(await ask(call)).toBe(429);
    // Each of the others finds the same budget used up.
    for (const other of calls("ns-1", WORLD_A)) {
      expect([other, await ask(other)]).toEqual([other, 429]);
    }
    const [own] = calls("ns-2", WORLD_B);
    expect(await ask(own!)).toBe(200);
    expect(await ask("GET /admin/database-size")).not.toBe(429);
  }
});

it("keeps what a user's agents and lists use apart from the user's worlds", async () => {
  const ask = platform("admin-kinds");
  const kinds = [
    `GET /worlds/${WORLD_A}`,
    "GET /api-keys?namespace=ns-1",
    "GET /admin/namespaces/ns-1/connections",
    `GET /admin/namespaces/ns-1/deleted-worlds?worldIds=${WORLD_A}`,
  ];
  for (const call of kinds) {
    for (let n = 0; n < 3; n++) expect(await ask(call)).toBe(200);
    expect(await ask(call)).toBe(429);
  }
});

it("can suspend a world while its user is at every other limit", async () => {
  const ask = platform("admin-suspend");
  const suspend = (world: string) => ask(`POST /worlds/${world}/suspend`);
  for (let n = 0; n < 4; n++) await ask(`POST /worlds/${WORLD_A}/resume`);
  expect(await ask(`POST /worlds/${WORLD_A}/resume`)).toBe(429);
  // Only that call has this budget.
  expect(await ask(`POST /worlds/${WORLD_A}/suspend/x`)).toBe(429);
  for (let n = 0; n < 3; n++) expect(await suspend(WORLD_A)).toBe(200);
  expect(await suspend(WORLD_A)).toBe(429);
  expect(await suspend(WORLD_B)).toBe(200);
});

it("finds the same user however the path is written", async () => {
  const ask = platform("admin-encoded");
  expect(await ask("GET /admin/namespaces/ns%2D1/write-budget")).toBe(200);
  expect(await ask("GET /admin/namespaces/ns-1/write-budget")).toBe(200);
  expect(await ask(`GET /worlds/${WORLD_A.replace("w", "%77")}`)).toBe(200);
  expect(await ask(`GET /worlds/${WORLD_A}`)).toBe(429);
});

it("counts calls for no known user together", async () => {
  const ask = platform("admin-nobody");
  expect(await ask("GET /worlds")).toBe(200);
  expect(await ask(`GET /worlds/${UNKNOWN}`)).toBe(404);
  expect(await ask("GET /worlds/%")).not.toBe(429);
  for (const call of [
    "GET /admin/database-size",
    `GET /worlds/${UNKNOWN}`,
    "GET /admin/namespaces/ns-1",
    "GET /x/namespaces/ns-1/embedding-providers",
    `GET /x/worlds/${WORLD_A}`,
  ]) {
    expect([call, await ask(call)]).toEqual([call, 429]);
  }
  expect(await ask(`GET /worlds/${WORLD_A}`)).toBe(200);
});

it("limits all users together, without counting refused calls", async () => {
  const ask = platform("admin-all");
  const budget = (user: number) => `GET /admin/namespaces/u${user}/usage`;
  // One user over the limit uses none of what the others share.
  for (let n = 0; n < 50; n++) await ask(budget(0));
  const all = 2 * ALL_USERS_LIMIT + 1;
  for (let n = 3; n < all; n++) {
    expect(await ask(budget(n))).toBe(200);
  }
  expect(await ask(budget(all))).toBe(429);
  expect(await ask(`GET /worlds/${WORLD_A}`)).toBe(429);
  // Other kinds of calls, and what the platform does for itself, still work.
  expect(await ask("GET /api-keys?namespace=ns-1")).toBe(200);
  expect(await ask("GET /admin/database-size")).not.toBe(429);
});

it("gives another key one budget, and looks up nothing for it", async () => {
  const ask = platform("admin-other-key");
  const token = "not-the-admin-key";
  const [first, second] = [WORLD_A, WORLD_B].map((id) => `GET /worlds/${id}`);
  for (const call of [first!, second!, "GET /api-keys?namespace=ns-1"]) {
    expect(await ask(call, token)).not.toBe(429);
  }
  const prepare = vi.spyOn(db, "prepare");
  for (const call of calls("ns-2", WORLD_B)) {
    expect(await ask(call, token)).toBe(429);
  }
  expect(prepare).not.toHaveBeenCalled();
});
