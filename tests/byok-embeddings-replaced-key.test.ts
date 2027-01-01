import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@/env";
import { getEmbeddingModel } from "@/lib/embeddings/catalog";
import { createEmbeddingService } from "@/lib/embeddings/provider";
import {
  addWorld,
  db,
  makeEnv,
  MODEL,
  openAiOk,
  useEmbeddingsHarness,
  WORLD_A,
} from "./helpers/byok-embeddings-harness";

vi.mock("@wazootech/worlds-cloudflare", () => ({
  createCloudflareWorldsSdk: vi.fn(),
}));

useEmbeddingsHarness();

// Made up. They end in the same four characters, which must not matter.
const OLD_KEY = "sk-test-old-key-0123456789-same";
const NEW_KEY = "sk-test-new-key-0123456789-same";
const REJECTED = "embedding provider rejected the credential";
const WORLD = { worldId: WORLD_A, namespace: "ns-1", embeddingModel: MODEL };

/** newInstance loads the modules again, so each instance has its own key cache. */
async function newInstance(env: Env, provider: typeof fetch) {
  vi.resetModules();
  const store = await import("@/lib/embeddings/store");
  const { resolveEmbeddingService } = await import("@/lib/embeddings/service");
  const open = async () =>
    (await resolveEmbeddingService(env, WORLD, {
      operation: "query",
      fetchImpl: provider,
    }))!;
  return {
    store,
    open,
    save: (key: string) => store.setCredential(env, "ns-1", "openai", key),
    /** search embeds one text with a new service, as a search of another world does. */
    search: async () => (await open()).embed(["text"]),
  };
}

/** fakeProvider refuses the keys in `refused` and notes the key of each call. */
function fakeProvider(...refused: string[]) {
  const used: string[] = [];
  const revoked = new Set(refused);
  const provider = (async (_url: unknown, init: RequestInit) => {
    const { authorization } = init.headers as Record<string, string>;
    const key = authorization.replace("Bearer ", "");
    used.push(key);
    return revoked.has(key)
      ? new Response("refused", { status: 401 })
      : openAiOk(1);
  }) as typeof fetch;
  return { provider, used, revoke: (key: string) => revoked.add(key) };
}

const credential = () =>
  db.raw
    .prepare(
      "SELECT status, consecutive_auth_failures AS failures FROM embedding_credentials WHERE namespace = 'ns-1'",
    )
    .get();

/** countKeyReads counts the reads of the stored key from now on. */
function countKeyReads() {
  const prepare = vi.spyOn(db, "prepare");
  return () =>
    prepare.mock.calls.filter(([sql]) =>
      sql.startsWith("SELECT * FROM embedding_credentials"),
    ).length;
}

let env: Env;

beforeEach(async () => {
  env = makeEnv();
  await addWorld(WORLD_A, "ns-1", MODEL);
  const { setWorldState } = await import("@/lib/embeddings/store");
  await setWorldState(env, WORLD_A, "ready", MODEL);
});

describe("two instances, and a key replaced on one of them", () => {
  /** Instance `b` has the old key cached; `a` replaces it; the old is revoked. */
  async function replaced() {
    const fake = fakeProvider();
    const a = await newInstance(env, fake.provider);
    const b = await newInstance(env, fake.provider);
    await a.save(OLD_KEY);
    await b.search();
    await a.save(NEW_KEY);
    fake.revoke(OLD_KEY);
    return { a, b, ...fake };
  }

  it("uses the new key after one refusal of the old, and keeps it active", async () => {
    const { b, used } = await replaced();
    await expect(b.search()).rejects.toThrow(REJECTED);
    expect(credential()).toEqual({ status: "active", failures: 0 });
    await b.search();
    await b.search();
    expect(used).toEqual([OLD_KEY, OLD_KEY, NEW_KEY, NEW_KEY]);
    expect(credential()).toEqual({ status: "active", failures: 0 });
  });

  it("goes on with the new key in a service that was already open", async () => {
    const { b, used } = await replaced();
    const service = await b.open();
    await expect(service.embed(["text"])).rejects.toThrow(REJECTED);
    await service.embed(["text"]);
    expect(used.at(-1)).toBe(NEW_KEY);
  });

  it("ignores refusals of the old key that arrive late, all at once", async () => {
    const { b, used } = await replaced();
    used.length = 0;
    const late = await Promise.allSettled([1, 2, 3, 4].map(() => b.search()));
    expect(late.map((r) => r.status)).toEqual(Array(4).fill("rejected"));
    expect(used).toEqual(Array(4).fill(OLD_KEY));
    expect(credential()).toEqual({ status: "active", failures: 0 });
  });

  it("keeps a new key that was cached before the old one's refusal arrived", async () => {
    const { a, b } = await replaced();
    await a.search();
    a.store.forgetRefusedKey("ns-1", "openai", OLD_KEY);
    const reads = countKeyReads();
    expect((await a.store.resolveApiKey(env, "ns-1", "openai"))?.key).toBe(
      NEW_KEY,
    );
    expect(reads()).toBe(0);
    // The other instance still holds the old key and drops it.
    b.store.forgetRefusedKey("ns-1", "openai", OLD_KEY);
    expect((await b.store.resolveApiKey(env, "ns-1", "openai"))?.key).toBe(
      NEW_KEY,
    );
  });

  it("does not let a success of the old key clear the new key's failures", async () => {
    const { a } = await replaced();
    const { credential_id: id } = (await a.store.getCredential(
      env,
      "ns-1",
      "openai",
    ))!;
    await a.store.recordAuthFailure(env, id, NEW_KEY);
    await a.store.recordAuthSuccess(env, id, OLD_KEY);
    expect(credential()).toEqual({ status: "active", failures: 1 });
    await a.store.recordAuthSuccess(env, id, NEW_KEY);
    expect(credential()).toEqual({ status: "active", failures: 0 });
  });

  it("marks the new key invalid when the provider refuses that one", async () => {
    const { a, b, revoke } = await replaced();
    revoke(NEW_KEY);
    await expect(b.search()).rejects.toThrow(REJECTED); // the old key
    await expect(b.search()).rejects.toThrow(REJECTED);
    await expect(a.search()).rejects.toThrow(REJECTED);
    expect(credential()).toEqual({ status: "active", failures: 2 });
    await expect(b.search()).rejects.toThrow(REJECTED);
    expect(credential()).toEqual({ status: "invalid", failures: 3 });
  });
});

describe("a key that really is invalid", () => {
  it("becomes invalid again after it is saved again", async () => {
    const { provider } = fakeProvider(OLD_KEY);
    const a = await newInstance(env, provider);
    for (let save = 0; save < 2; save++) {
      await a.save(OLD_KEY);
      expect(credential()).toEqual({ status: "active", failures: 0 });
      for (let i = 0; i < 3; i++) {
        await expect(a.search()).rejects.toThrow(REJECTED);
      }
      expect(credential()).toEqual({ status: "invalid", failures: 3 });
    }
  });

  it("costs an open service one provider call and one more read of the key", async () => {
    const { provider, used } = fakeProvider(OLD_KEY);
    const a = await newInstance(env, provider);
    await a.save(OLD_KEY);
    const service = await a.open();
    const reads = countKeyReads();
    for (let i = 0; i < 10; i++) {
      await expect(service.embed(["text"])).rejects.toThrow(REJECTED);
    }
    expect(used).toHaveLength(1);
    expect(reads()).toBe(2);
  });

  it("stops an open service when the refusal makes the key invalid", async () => {
    const { provider, used } = fakeProvider(OLD_KEY);
    const a = await newInstance(env, provider);
    await a.save(OLD_KEY);
    const service = await a.open();
    await expect(a.search()).rejects.toThrow(REJECTED);
    await expect(a.search()).rejects.toThrow(REJECTED);
    const reads = countKeyReads();
    for (let i = 0; i < 10; i++) {
      await expect(service.embed(["text"])).rejects.toThrow(REJECTED);
    }
    expect(credential()).toEqual({ status: "invalid", failures: 3 });
    expect(used).toHaveLength(3);
    expect(reads()).toBe(1);
  });
});

describe("an open service, when refusals and calls overlap", () => {
  const service = (fetchImpl: typeof fetch, overrides = {}) =>
    createEmbeddingService({
      model: getEmbeddingModel(MODEL)!,
      getApiKey: async () => OLD_KEY,
      reserve: async () => {},
      fetchImpl,
      ...overrides,
    });

  it("stops at the first refusal, and a late one of a replaced key does not undo it", async () => {
    let current = "old";
    const answers: Array<() => void> = [];
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) =>
          answers.push(() => resolve(new Response("", { status: 401 }))),
        ),
    );
    const svc = service(fetchImpl as unknown as typeof fetch, {
      getApiKey: async () => current,
    });
    const early = expect(svc.embed(["a"])).rejects.toThrow(REJECTED);
    // Wait for it, so that answers[0] is the early call.
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    const late = expect(svc.embed(["b"])).rejects.toThrow(REJECTED);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    current = "new";
    answers[0]();
    await early;
    // The new key is refused too, which stops the service.
    const last = expect(svc.embed(["c"])).rejects.toThrow(REJECTED);
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    answers[2]();
    await last;
    answers[1]();
    await late;
    await expect(svc.embed(["d"])).rejects.toThrow(REJECTED);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("calls the provider no more while a refusal is being recorded", async () => {
    let recorded = () => {};
    const fetchImpl = vi.fn(async () => new Response("", { status: 401 }));
    const svc = service(fetchImpl as unknown as typeof fetch, {
      onAuthFailure: () => new Promise<void>((resolve) => (recorded = resolve)),
    });
    const first = expect(svc.embed(["a"])).rejects.toThrow();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(svc.embed(["b"])).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    recorded();
    await first;
  });
});
