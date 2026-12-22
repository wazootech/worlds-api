import { describe, expect, it, vi } from "vitest";
import { FULL_TOKEN, request, useAbuseMocks } from "./helpers/abuse-harness";

vi.mock("../src/lib/world-db", () => ({
  resolveWorldDatabase: vi.fn(),
  getWorldSdk: vi.fn(),
}));
vi.mock("../src/lib/db", () => ({
  getDb: vi.fn(),
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn(),
}));

useAbuseMocks();

const WORLD = "w_00000000000000000000000001";

// worlds-api#239: a request that fails schema validation answers with the
// documented ErrorResponse shape, not the library's `{ success, error }` body.
describe("validation failures use ErrorResponse", () => {
  it.each([
    [
      "body",
      `/worlds/${WORLD}/search`,
      { method: "POST", body: JSON.stringify({ query: "x", limit: 500 }) },
      "limit: ",
    ],
    ["query", `/worlds/${WORLD}/export?limit=1&limit=2`, {}, "limit: "],
    ["path", "/worlds/not-a-world-id", {}, "worldId: "],
  ])("%s", async (_where, path, init, prefix) => {
    const res = await request(FULL_TOKEN, path, init);
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["error"]);
    const error = body.error as Record<string, unknown>;
    expect(Object.keys(error).sort()).toEqual(["code", "message", "retryable"]);
    expect(error).toMatchObject({ code: "INVALID_ARGUMENT", retryable: false });
    expect(error.message).toEqual(expect.stringContaining(prefix));
    expect(() => JSON.parse(error.message as string)).toThrow();
  });

  it("answers 415 to a body that isn't sent as JSON", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await request(FULL_TOKEN, `/worlds/${WORLD}/import`, {
      method: "POST",
      headers: { "Content-Type": "text/turtle" },
      body: "<urn:s> <urn:p> <urn:o> .",
    });
    expect(res.status).toBe(415);
    expect(await res.json()).toMatchObject({
      error: { code: "UNSUPPORTED_CONTENT_TYPE", retryable: false },
    });
  });

  it("puts one problem per line", async () => {
    const res = await request(FULL_TOKEN, `/worlds/${WORLD}/search`, {
      method: "POST",
      body: JSON.stringify({ query: 1, limit: 500 }),
    });
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message.split("\n")).toHaveLength(2);
  });
});
