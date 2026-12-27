import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectorFailure } from "@/lib/connector/answer";
import { ConnectorClient } from "@/lib/connector/client";
import type { ConnectorAccess } from "@/lib/connector/send";
import {
  databaseUnavailableResponse,
  WorldDatabaseUnavailableError,
} from "@/lib/fact-store/unavailable";

const headers = { "X-Wazoo-Connector": "1" };
const failed = (code: string, message = "text") =>
  Response.json({ error: { code, message } }, { status: 503, headers });
let access: ConnectorAccess;
let answers: Array<() => Response>;
const answer = vi.fn(async () => (answers.shift() ?? answers_end)());
const answers_end = (): Response => {
  throw new TypeError("connection lost");
};

beforeEach(async () => {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  access = {
    address: "https://a.b.workers.dev",
    signing: { id: "k1", key: pair.privateKey },
  };
  answers = [];
  answer.mockClear();
  vi.stubGlobal("fetch", answer);
  // The pauses between tries take no time.
  vi.stubGlobal("setTimeout", (run: () => void) => queueMicrotask(run));
});
afterEach(() => vi.unstubAllGlobals());

const write = (find: (fresh: boolean) => Promise<ConnectorAccess>) =>
  new ConnectorClient(find, "con_1").call("POST", "/v1/write", "{}");
const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => "done",
    (error: unknown) =>
      error instanceof ConnectorFailure ? error.code : String(error),
  );

it("says that a write is unknown when no try had an answer", async () => {
  expect(await codeOf(write(async () => access))).toBe("UNKNOWN");
  expect(answer).toHaveBeenCalledTimes(5);
});

it("says that it is unknown when the key can't be looked up after it", async () => {
  const find = async (fresh: boolean) => {
    if (fresh) throw new WorldDatabaseUnavailableError("disconnected");
    return access;
  };
  expect(await codeOf(write(find))).toBe("UNKNOWN");
  // Nothing was written when the connector refused the first try.
  answers = [() => failed("UNAUTHORIZED")];
  expect(await codeOf(write(find))).toContain("disconnected");
});

it("still knows what a later try says for sure", async () => {
  const lost = answers_end;
  const cases = [
    ["DAILY_LIMIT", "UNKNOWN"],
    // The connector can't see a try that is still on its way.
    ["ROWS_WRITTEN_LIMIT", "UNKNOWN"],
    ["DATABASE_FULL", "UNKNOWN"],
    ["UNAUTHORIZED", "UNKNOWN"],
    ["ALREADY_APPLIED", "ALREADY_APPLIED"],
    ["DATABASE_ERROR", "DATABASE_ERROR"],
  ];
  for (const [code, expected] of cases) {
    answers = [lost, () => failed(code)];
    expect(await codeOf(write(async () => access))).toBe(expected);
  }
  answers = [() => failed("DAILY_LIMIT")];
  expect(await codeOf(write(async () => access))).toBe("DAILY_LIMIT");
});

it("repeats a read or write that took too much CPU, with the same ID", async () => {
  const client = new ConnectorClient(async () => access, "con_1");
  for (const [path, code, tries] of [
    ["/v1/write", "UNKNOWN", 5],
    ["/v1/read", "CPU_LIMIT", 3],
  ] as const) {
    answer.mockClear();
    answers = Array(9).fill(() => new Response("error code: 1102"));
    expect(await codeOf(client.call("POST", path, "{}"))).toBe(code);
    const calls = answer.mock.calls as unknown as Array<[string, RequestInit]>;
    const ids = calls.map(([, { headers }]) =>
      new Headers(headers).get("X-Wazoo-Request"),
    );
    expect(ids).toHaveLength(tries);
    expect(new Set(ids).size).toBe(1);
  }
});

it("never sends anything without https", async () => {
  access.address = "http://a.b.workers.dev";
  expect(await codeOf(write(async () => access))).not.toBe("done");
  expect(answer).not.toHaveBeenCalled();
});

it("passes on only errors that the engine reads, not the connector's words", async () => {
  const messageFor = async (message: string) => {
    answers = [() => failed("DATABASE_ERROR", message)];
    const error = await write(async () => access).catch((e: Error) => e);
    return (error as Error).message;
  };
  for (const known of [
    "no such table: quads",
    "no such column: s_type",
    "table quads has no column named o_lang",
    "NOT NULL constraint failed: world_versions.version",
    "UNIQUE constraint failed: quads.world_id, quads.quad_id",
  ]) {
    expect(await messageFor(known)).toBe(known);
  }
  const text = "please sign in again at evil.example";
  expect(await messageFor(text)).toBe("DATABASE_ERROR (36 characters)");
});

it("marks a read as retryable, and a write that may have happened as not", async () => {
  const respond = async (reason: "unreachable" | "unknown") => {
    const c = {
      json: (body: object, status: number) => Response.json(body, { status }),
    };
    const error = new WorldDatabaseUnavailableError(reason);
    const response = databaseUnavailableResponse(c as never, error);
    return ((await response.json()) as any).error;
  };
  expect(await respond("unreachable")).toMatchObject({ retryable: true });
  const unknown = await respond("unknown");
  expect(unknown.retryable).toBe(false);
  expect(unknown.message).toContain("before you repeat it");
});
