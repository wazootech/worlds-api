import { expect, it, vi } from "vitest";
import {
  http,
  makeEnv,
  useCleanupHarness,
} from "./helpers/byok-cleanup-harness";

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
  return async (path: string, token = key, method = "GET") =>
    (await http(env, token, path, { method })).status;
}
const connections = (namespace: string, rest = "") =>
  `/admin/namespaces/${namespace}/connections${rest}`;

it("lets several users connect at once without using up other calls", async () => {
  const ask = platform("admin-many");
  for (const user of ["u1", "u2", "u3"]) {
    for (let n = 0; n < 3; n++) {
      expect(await ask(connections(user))).toBe(200);
    }
  }
  // Creating worlds and tokens has the budget of the key, still whole.
  for (let n = 0; n < 3; n++) {
    expect(await ask("/admin/database-size")).not.toBe(429);
  }
  expect(await ask("/admin/database-size")).toBe(429);
  // Nor do those calls use up what connecting needs.
  expect(await ask(connections("u4"))).toBe(200);
});

it("still limits the calls for one user, whichever they are", async () => {
  const ask = platform("admin-one");
  const one = connections("u1", "/con_unknown");
  expect(await ask(connections("u1"))).toBe(200);
  expect(await ask(one)).toBe(404);
  expect(await ask(one, undefined, "DELETE")).toBe(404);
  expect(await ask(`${one}/activate`, undefined, "POST")).toBe(429);
  expect(await ask(connections("u1"))).toBe(429);
  expect(await ask(connections("u2"))).toBe(200);
});

it("gives other keys and other paths no budget of their own", async () => {
  const ask = platform("admin-others");
  for (let n = 0; n < 3; n++) {
    expect(await ask(connections(`u${n}`), "not-the-admin-key")).toBe(403);
    expect(await ask(`/admin/namespaces/u${n}/connections-x`)).toBe(404);
  }
  expect(await ask(connections("u9"), "not-the-admin-key")).toBe(429);
  expect(await ask("/admin/namespaces/u9/connections-x")).toBe(429);
});
