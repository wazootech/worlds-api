import { beforeEach, expect, it, vi } from "vitest";
import type { Env } from "@/env";
import { setCredential, setWorldState } from "@/lib/embeddings/store";
import { getWorldSdk, resolveWorldDatabase } from "@/lib/world-db";
import {
  addWorld,
  createSdkMock,
  db,
  makeEnv,
  MODEL,
  SECRET_KEY,
  useEmbeddingsHarness,
  WORLD_A,
} from "./helpers/byok-embeddings-harness";

vi.mock("@wazootech/worlds-cloudflare", () => ({
  createCloudflareWorldsSdk: vi.fn(),
}));

useEmbeddingsHarness();

const embeds = async () => (await resolveWorldDatabase(env, WORLD_A))!.embeds;

let env: Env;

beforeEach(async () => {
  env = makeEnv();
  await addWorld(WORLD_A, "ns-1", MODEL);
  await setCredential(env, "ns-1", "openai", SECRET_KEY);
  await setWorldState(env, WORLD_A, "ready", MODEL);
});

it("uses the vectors of a ready or partial world", async () => {
  expect(await embeds()).toBe(true);
  await setWorldState(env, WORLD_A, "partial", MODEL);
  expect(await embeds()).toBe(true);
  await setWorldState(env, WORLD_A, "stale", MODEL);
  expect(await embeds()).toBeUndefined();
});

it("finds the key of the provider that a longer model name begins with", async () => {
  const model = "openrouter/openai/text-embedding-3-small";
  db.raw.prepare("UPDATE worlds SET embedding_model = ?").run(model);
  await setWorldState(env, WORLD_A, "ready", model);
  expect(await embeds()).toBeUndefined();
  await setCredential(env, "ns-1", "openrouter", SECRET_KEY);
  expect(await embeds()).toBe(true);
});

it.each([
  ["the key is invalid", "UPDATE embedding_credentials SET status = 'invalid'"],
  ["the key is revoked", "UPDATE embedding_credentials SET status = 'revoked'"],
  ["the key is of another account", "UPDATE worlds SET namespace = 'ns-2'"],
  [
    "the vectors are of another model",
    "UPDATE worlds SET embedding_model = 'openai/text-embedding-3-large'",
  ],
  ["there is no state", "DELETE FROM world_embedding_state"],
])("does not use them when %s", async (_, change) => {
  db.raw.exec(change);
  expect(await embeds()).toBeUndefined();
});

it("tries again on the next request when the embedder could not be made", async () => {
  const ref = (await resolveWorldDatabase(env, WORLD_A))!;
  await getWorldSdk({ ...env, EMBEDDING_KEK_V1: undefined }, ref);
  await getWorldSdk(env, ref);
  await getWorldSdk(env, ref);
  const models = createSdkMock.mock.calls.map(([o]) => o.embeddingModels);
  expect(models).toEqual([undefined, [expect.anything()]]);
});
