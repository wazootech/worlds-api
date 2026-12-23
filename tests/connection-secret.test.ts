import { expect, it } from "vitest";
import type { Env } from "@/env";
import { currentKek, openKey, sealKey } from "@/lib/embeddings/envelope";

it("can't open a key of the secret's other use, in either direction", async () => {
  const env = { EMBEDDING_KEK_V1: btoa("k".repeat(32)) } as Env;
  const bound = new TextEncoder().encode("the same everywhere");
  const embedding = (await currentKek(env))!;
  const connection = (await currentKek(env, "connection"))!;
  const a = await sealKey(embedding, "embedding key", bound);
  const b = await sealKey(connection, "connection key", bound);
  expect(await openKey(embedding, a, bound)).toBe("embedding key");
  expect(await openKey(connection, b, bound)).toBe("connection key");
  expect(await openKey(connection, a, bound)).toBeNull();
  expect(await openKey(embedding, b, bound)).toBeNull();
});
