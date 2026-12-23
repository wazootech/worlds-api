import { resolve } from "node:path";
import { afterAll, beforeAll, vi } from "vitest";
import { createTestHarness } from "wrangler";
import { newKey, type Signing, signedRequest } from "./signed-client";

type Row = Record<string, unknown>;

export interface Statement {
  sql: string;
  args?: unknown[];
}

/** The fields that the connector's JSON answers can have. */
export interface AnswerBody {
  error?: { code: string; message: string; now?: number };
  results?: Array<{ results: Row[]; meta: Row }>;
  [field: string]: unknown;
}

function parse(text: string): AnswerBody {
  try {
    return JSON.parse(text) as AnswerBody;
  } catch {
    return {};
  }
}

/** Runs the real connector on a local D1, with two keys that may sign. */
export function useConnector() {
  // Other programs can slow the machine down a lot.
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 90_000 });
  const first = newKey();
  const second = newKey();
  const server = createTestHarness({
    workers: [
      {
        configPath: resolve(__dirname, "../../wrangler.toml"),
        vars: { KEYS: JSON.stringify({ k1: first.raw, k2: second.raw }) },
      },
    ],
  });
  beforeAll(async () => {
    await server.listen();
  }, 90_000);
  afterAll(() => server.close());

  async function send(
    method: string,
    path: string,
    body?: string,
    signing: Partial<Signing> = {},
  ) {
    const key = first.privateKey;
    const request = signedRequest(method, path, body, { key, ...signing });
    const response = await server.fetch(request.url, request.init);
    const text = await response.text();
    const json = parse(text);
    return { status: response.status, text, json, code: json.error?.code };
  }

  /** Sends the headers now and the body after `delay` milliseconds. */
  async function sendSlowly(
    path: string,
    body: string,
    delay: number,
    id: string,
  ) {
    const signing = { key: first.privateKey, id };
    const { url, init } = signedRequest("POST", path, body, signing);
    const slow = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(Buffer.from(body.slice(0, 1)));
        await new Promise((done) => setTimeout(done, delay));
        controller.enqueue(Buffer.from(body.slice(1)));
        controller.close();
      },
    });
    const { status, text } = await server
      .fetch(url, { ...init, body: slow, duplex: "half" })
      .then(async (answer) => ({
        status: answer.status,
        text: await answer.text(),
      }));
    return { status, code: parse(text).error?.code };
  }

  const read = (statements: Statement[], text?: boolean) =>
    send("POST", "/v1/read", JSON.stringify({ statements, text }));

  return {
    second,
    server,
    send,
    sendSlowly,
    read,
    write: (
      statements: Statement[],
      signing?: Partial<Signing>,
      transfer?: { id: string; pieces: number },
    ) =>
      send(
        "POST",
        "/v1/write",
        JSON.stringify({ statements, transfer }),
        signing,
      ),
    /** The rows of one query, read through the connector. */
    async rows(sql: string, ...args: unknown[]): Promise<Row[]> {
      const { json, text } = await read([{ sql, args }]);
      if (!json.results) throw new Error(text);
      return json.results[0].results;
    },
  };
}
