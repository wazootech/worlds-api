import { afterAll, beforeAll, beforeEach, expect, vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import app from "@/app";
import type { Env } from "@/env";
import { sha256Hex } from "@/lib/crypto";
import { ensureControlPlaneSchema } from "@/lib/d1-schema";
import connector from "../../connector/src/index";
import type { FakeVectorize } from "./byok-cleanup-harness";

type Database = Env["DB"];
type Answer = { status: number; body: any };

export const ACCOUNT = "a".repeat(32);
export const KEK = btoa("k".repeat(32));
export const PREPARED = { cloudflareAccountId: ACCOUNT };
export const OTHER = { cloudflareAccountId: "b".repeat(32) };
const FACTS = Array.from(
  { length: 300 },
  (_, i) => `<urn:s${i}> <urn:p> "quokka ${i}" .`,
);

/** The status and the error code of an answer. */
export const failure = ({ status, body }: Answer) => [
  status,
  body?.error?.code,
];

async function openDatabase() {
  return getPlatformProxy<{ DB: Database }>({
    configPath: "wrangler.local.toml",
    persist: false,
    remoteBindings: false,
  });
}

/** Deletes everything in a database, as for a new one. */
export async function empty(database: Database) {
  const { results } = await database
    .prepare(
      `SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view')
       AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'chunks_fts_%'
       ORDER BY name = 'chunks_fts' DESC`,
    )
    .all<{ type: string; name: string }>();
  for (const { type, name } of results) {
    await database.prepare(`DROP ${type} ${name}`).run();
  }
}

/** Our database and a user's Cloudflare account, both local, with real D1. */
export function useCloudflareAccount() {
  const cloud = {
    ours: {} as Database,
    /** The database in the user's account. */
    theirs: {} as Database,
    /** The value of KEYS of each uploaded Worker, by its name. */
    workers: new Map<string, string>(),
    env: {} as Env,
    /** The search index in the user's account. Without one, search is by word. */
    index: undefined as FakeVectorize | undefined,
    /** Answers in place of the connector. */
    impostor: undefined as (() => Response | Promise<Response>) | undefined,
    /** Runs around a request to the connector, for what happens meanwhile. */
    around: undefined as
      | ((path: string, send: () => Promise<Response>) => Promise<Response>)
      | undefined,
  };
  const proxies: Array<Awaited<ReturnType<typeof openDatabase>>> = [];
  beforeAll(async () => {
    proxies.push(await openDatabase(), await openDatabase());
    [cloud.ours, cloud.theirs] = proxies.map(({ env }) => env.DB);
  }, 90_000);
  afterAll(() => Promise.all(proxies.map(({ dispose }) => dispose())));

  beforeEach(async () => {
    await empty(cloud.ours);
    await empty(cloud.theirs);
    cloud.workers.clear();
    cloud.index = undefined;
    cloud.impostor = undefined;
    cloud.around = undefined;
    cloud.env = {
      // A new object, so that nothing is remembered from the last test.
      DB: Object.create(cloud.ours, {
        prepare: { value: (sql: string) => cloud.ours.prepare(sql) },
        batch: { value: (list: never[]) => cloud.ours.batch(list) },
      }),
      WORLDS_API_ADMIN_KEY: "admin-key",
      RATE_LIMIT_RPM: "0",
      EMBEDDING_KEK_V1: KEK,
    } as Env;
    await ensureControlPlaneSchema(cloud.ours);
    await cloud.ours
      .prepare(
        `INSERT INTO api_keys (uid, key_hash, name, namespace, scopes, expires_at)
         VALUES ('u', ?, '', 'ns', '["data:read","data:write","worlds:write"]', '2099-01-01T00:00:00.000Z')`,
      )
      .bind(await sha256Hex("w-token"))
      .run();
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (cloud.impostor) return cloud.impostor();
      const KEYS = cloud.workers.get(new URL(url).host.split(".")[0]);
      if (!KEYS) return new Response("error code: 1042", { status: 404 });
      const VECTORS = cloud.index as never;
      const env = { DB: cloud.theirs as never, KEYS, VECTORS };
      const send = async () => connector.fetch(new Request(url, init), env);
      const { around } = cloud;
      return around ? around(new URL(url).pathname, send) : send();
    });
  });

  const call = async (
    method: string,
    path: string,
    body?: unknown,
    token = "admin-key",
  ): Promise<Answer> => {
    const response = await app.request(
      path,
      {
        method,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      },
      cloud.env as unknown as Record<string, unknown>,
      { waitUntil: () => {}, passThroughOnException: () => {} } as never,
    );
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  /** A request of the setup API for the namespace `ns`. */
  const setup = (method: string, path = "", body?: unknown) =>
    call(method, `/admin/namespaces/ns/connections${path}`, body);
  const addressOf = (worker: string) => `https://${worker}.example.workers.dev`;
  /** Prepares and uploads, and returns the ID, the Worker and its address. */
  const upload = async (input: object = PREPARED) => {
    const { status, body } = await setup("POST", "", input);
    expect(status, JSON.stringify(body)).toBe(200);
    cloud.workers.set(body.workerName, body.keys);
    return {
      id: body.connection.id as string,
      worker: body.workerName as string,
      address: addressOf(body.workerName),
    };
  };
  const activate = (
    { id, address }: { id: string; address: string },
    more: object = {},
  ) => setup("POST", `/${id}/activate`, { address, ...more });
  /** A connection in use. */
  const connect = async () => {
    const uploaded = await upload();
    const { status, body } = await activate(uploaded);
    expect([status, body.connection?.state]).toEqual([200, "active"]);
    return uploaded;
  };
  const user = (method: string, path: string, body?: unknown) =>
    call(method, path, body, "w-token");
  /** A new world of the namespace, with 300 facts. */
  const newWorld = async (): Promise<string> => {
    const created = await user("POST", "/worlds", { displayName: "w" });
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
    const { worldId, uid, id = worldId ?? uid } = created.body;
    const imported = await user("POST", `/worlds/${id}/import`, {
      data: FACTS.join("\n"),
    });
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    return id;
  };
  const read = (world: string) =>
    user("POST", `/worlds/${world}/sparql`, {
      query: "SELECT ?s { ?s <urn:p> ?o }",
    });
  const size = async (world: string) =>
    (await read(world)).body.results?.bindings.length;
  /** Rows of our own database. */
  const stored = async (sql: string) =>
    (await cloud.ours.prepare(sql).all<any>()).results;
  return Object.assign(cloud, {
    call,
    user,
    newWorld,
    read,
    size,
    stored,
    setup,
    upload,
    activate,
    connect,
    addressOf,
  });
}
