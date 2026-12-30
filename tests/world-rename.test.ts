import { expect, it } from "vitest";
import {
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

useCleanupHarness();

it("shows the new name of a renamed World", async () => {
  const path = `/worlds/${WORLD_A}`;
  const renamed = await http(makeEnv(), "w-token", path, {
    method: "PATCH",
    body: JSON.stringify({ displayName: "Harbor log" }),
  });
  expect(renamed.status).toBe(200);
  const read = await http(makeEnv(), "w-token", path);
  expect(await readJson(read)).toMatchObject({ displayName: "Harbor log" });
});
