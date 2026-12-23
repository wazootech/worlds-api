import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, vi } from "vitest";
import { createTestHarness } from "wrangler";
import type { ConnectorAccess } from "@/lib/connector/client";
import { base64url } from "@/lib/connector/signing";

/** The connection that the network's database belongs to. */
export const CONNECTION = "con_test";
export const ADDRESS = "https://wazoo-test.example.workers.dev";

type D1Database = import("@cloudflare/workers-types").D1Database;
type Send = () => Promise<Response>;
/** Decides what happens to a request instead of only sending it. */
export type Fault = (send: Send, request: Request) => Promise<Response>;

/** The real connector on a local D1, behind a network that tests can break. */
export function useConnectorNetwork() {
  const network = {
    access: {} as ConnectorAccess,
    /** `METHOD /path` of each request, with the transfer IDs left out. */
    sent: [] as string[],
    /** The request ID of each request. */
    ids: [] as string[],
    fault: undefined as Fault | undefined,
    database: {} as D1Database,
  };
  let server: ReturnType<typeof createTestHarness>;
  let ours: typeof fetch | undefined;
  beforeAll(async () => {
    const pair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
    network.access = {
      address: ADDRESS,
      signing: { id: "k1", key: pair.privateKey },
    };
    server = createTestHarness({
      workers: [
        {
          configPath: resolve(__dirname, "../../connector/wrangler.toml"),
          vars: { KEYS: JSON.stringify({ k1: base64url(raw) }) },
        },
      ],
    });
    await server.listen();
    const env = await server.getWorker().getEnv();
    network.database = env.DB;
    await claim(network.database);
    install();
  }, 90_000);
  /** Other addresses go to the `fetch` that a harness installed before. */
  const install = () => {
    const others = globalThis.fetch;
    if (others === ours) return;
    ours = async (url, init) => {
      if (!String(url).startsWith(ADDRESS)) return others(url, init);
      return exchange(String(url), init ?? {});
    };
    vi.stubGlobal("fetch", ours);
  };
  const exchange = async (url: string, init: RequestInit) => {
    const request = new Request(url, init);
    const path = new URL(url).pathname.replace(/\d{13}-[0-9a-f]{32}/, "ID");
    network.sent.push(`${request.method} ${path}`);
    network.ids.push(request.headers.get("x-wazoo-request") ?? "");
    const send = async () =>
      (await server.fetch(url, init as never)) as unknown as Response;
    return network.fault ? network.fault(send, request) : send();
  };
  beforeEach(install);
  afterEach(() => {
    network.fault = undefined;
    network.sent = [];
    network.ids = [];
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await server.close();
  });
  return network;
}

/** Makes a database belong to a connection, as an activation does. */
export async function claim(database: D1Database, id = CONNECTION) {
  await database.batch([
    database.prepare(
      "CREATE TABLE IF NOT EXISTS wazoo_connection (id TEXT NOT NULL PRIMARY KEY)",
    ),
    database.prepare("DELETE FROM wazoo_connection"),
    database.prepare("INSERT INTO wazoo_connection VALUES (?)").bind(id),
  ]);
}

/** The request is done, but its answer never arrives, this many times. */
export function loseAnswers(times: number, path = /./): Fault {
  return async (send, request) => {
    const response = await send();
    if (times > 0 && path.test(request.url)) {
      times--;
      throw new TypeError("connection lost");
    }
    return response;
  };
}
