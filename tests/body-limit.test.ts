import { describe, expect, it } from "vitest";
import app from "@/app";
import type { Env } from "@/env";

const env = { MAX_IMPORT_BYTES: "100", RATE_LIMIT_RPM: "0" } as unknown as Env;
const PATH = "/worlds/w_00000000000000000000000001/import";

/** A body without a content-length, sent in two parts. */
function streamed(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 60));
      controller.enqueue(bytes.slice(60));
      controller.close();
    },
  });
}

async function send(body: BodyInit, length?: number) {
  const init = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(length !== undefined && { "Content-Length": String(length) }),
    },
    body,
    duplex: "half",
  };
  const res = await app.request(PATH, init as RequestInit, env);
  const { error } = (await res.json()) as { error: { code: string } };
  return { status: res.status, code: error.code };
}

describe("a body over the limit", () => {
  // Not JSON, so a 413 shows that nothing parsed it or looked at the key.
  const tooLarge = { status: 413, code: "PAYLOAD_TOO_LARGE" };

  it("is refused by its declared length", async () => {
    expect(await send("{".repeat(101), 101)).toEqual(tooLarge);
  });

  it("is refused while it streams in without a length", async () => {
    expect(await send(streamed("{".repeat(101)))).toEqual(tooLarge);
  });

  it("is a body of one byte more than the limit", async () => {
    const res = await send(streamed("{".repeat(100)));
    expect(res.status).toBe(400);
  });
});
