import { afterEach, expect, it, vi } from "vitest";
import app from "@/app";
import { setCredential } from "@/lib/embeddings/store";
import { client, type Send } from "../real/client";
import { timeTravel } from "../real/time-travel";
import { trial, type Trial } from "../real/trial";
import { FakeVectorize } from "./helpers/byok-cleanup-harness";
import { ACCOUNT, useCloudflareAccount } from "./helpers/cloudflare-account";

// The real-provider checks, run against the real connector on a local D1. The
// platform API is stood in for: it lives in wazoo-api.
vi.setConfig({ testTimeout: 120_000 });
const cloud = useCloudflareAccount();
afterEach(() => vi.unstubAllGlobals());

const send: Send = async (path, init) =>
  app.request(
    path,
    init,
    cloud.env as never,
    {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as never,
  );

const json = (body: unknown, status = 200) => Response.json(body, { status });

/** The platform routes the trial calls, answered by the Worlds API. */
function platform({ others = [] as string[], accountId = ACCOUNT } = {}): Send {
  return async (path, { method, body }) => {
    if (path === "/v1/users/me/cloudflare") {
      const resources = { databaseId: "db" };
      const state = "CONNECTED";
      return json({
        connection: { state, accountId, searchByMeaning: true, resources },
      });
    }
    if (path.endsWith("/auth/tokens")) {
      return json({ token: { token: "w-token" } }, 201);
    }
    if (method === "GET") {
      const listed = others.map((displayName) => ({ id: "x", displayName }));
      return json({ worlds: listed });
    }
    if (method === "DELETE") {
      const id = path.split("/").pop()!;
      expect((await cloud.user("DELETE", `/worlds/${id}`)).status).toBe(204);
      return json({});
    }
    const made = await cloud.user(
      "POST",
      "/worlds",
      JSON.parse(body as string),
    );
    const { id, storageLocation } = made.body;
    return json({ world: { id, storageLocation } }, 201);
  };
}

/** An embedding service that only knows whether a text is about insects. */
function stubEmbeddings() {
  const connector = fetch;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!url.startsWith("https://api.openai.com/")) return connector(url, init);
    const { input } = JSON.parse(init.body as string) as { input: string[] };
    const data = input.map((text, index) => {
      const embedding = new Array<number>(1536).fill(0);
      embedding[/insects|honeybees/i.test(text) ? 0 : 1] = 1;
      return { index, embedding };
    });
    return json({ data });
  });
}

/** Connects the local account, with a search index and an embedding key. */
async function connect() {
  cloud.index = new FakeVectorize();
  await cloud.connect();
  await setCredential(cloud.env, "ns", "openai", "sk-test-0123456789abcdef");
  stubEmbeddings();
}

const run = (platformApi: Send, options: Partial<Trial> = {}) =>
  trial({
    accountId: ACCOUNT,
    platform: client(platformApi, "platform-token"),
    data: (key) => client(send, key),
    rewind: async (_, change) => {
      await change();
      await cloud.theirs
        .prepare("DELETE FROM quads WHERE s = 'urn:e2e:later'")
        .run();
    },
    ...options,
  });

const states = () => cloud.stored("SELECT state FROM worlds");

it("passes against a connected account, and deletes its World", async () => {
  await connect();
  await run(platform());
  expect(await states()).toEqual([{ state: "deleted" }]);
});

it("fails when the rewind changes nothing, and still deletes its World", async () => {
  await connect();
  const rewind: Trial["rewind"] = (_, change) => change();
  await expect(run(platform(), { rewind, settleMs: 100 })).rejects.toThrow();
  expect(await states()).toEqual([{ state: "deleted" }]);
});

it("refuses an account that holds other Worlds", async () => {
  await expect(run(platform({ others: ["My notes"] }))).rejects.toThrow(
    "it holds other Worlds",
  );
  expect(await states()).toEqual([]);
});

it("refuses a login connected to another account, without naming it", async () => {
  const other = "b".repeat(32);
  const error = await run(platform({ accountId: other })).catch((e) => e);
  expect(error.message).toContain("another one is connected");
  expect(error.message).not.toContain(other);
  expect(await states()).toEqual([]);
});

it("restores the bookmark it read before the change", async () => {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, { method }: RequestInit) => {
    calls.push(`${method} ${url.split("/client/v4")[1]}`);
    return json({ result: { bookmark: "00-a b" } });
  });
  await timeTravel("acc", "token")("db", async () => {
    calls.push("change");
  });
  const base = "/accounts/acc/d1/database/db/time_travel";
  expect(calls).toEqual([
    `GET ${base}/bookmark`,
    "change",
    `POST ${base}/restore?bookmark=00-a%20b`,
  ]);
});

it("never restores without a bookmark, and names no account", async () => {
  const change = vi.fn();
  for (const [body, status] of [
    [{ result: {} }, 200],
    [{ errors: [] }, 403],
  ] as const) {
    vi.stubGlobal("fetch", async () => json(body, status));
    const error = await timeTravel("acc-id", "token")("db", change).catch(
      (e) => e,
    );
    expect(error.message).toMatch(/^Time Travel: /);
    expect(error.message).not.toContain("acc-id");
  }
  expect(change).not.toHaveBeenCalled();
});
