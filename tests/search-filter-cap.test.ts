import { describe, expect, it, vi } from "vitest";
import { SearchRequestSchema } from "@/lib/schemas";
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
const values = (count: number) =>
  Array.from({ length: count }, (_, index) => `urn:v${index}`);

// worlds-api#238: each filter list has a documented maximum length.
describe("search filter list cap", () => {
  const lists = ["include", "exclude"].flatMap((side) =>
    ["subjects", "predicates", "graphs"].map((field) => [side, field]),
  );

  it.each(lists)("accepts 1000 %s.%s", (side, field) => {
    const filter = { [side]: { [field]: values(1000) } };
    const result = SearchRequestSchema.safeParse({ query: "x", filter });
    expect(result.success).toBe(true);
  });

  it.each(lists)("answers 400 above 1000 %s.%s", async (side, field) => {
    const filter = { [side]: { [field]: values(1001) } };
    const res = await request(FULL_TOKEN, `/worlds/${WORLD}/search`, {
      method: "POST",
      body: JSON.stringify({ query: "x", filter }),
    });
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as {
      error: { code: string; message: string };
    };
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toBe(
      `filter.${side}.${field}: Too many values: at most 1000 are allowed`,
    );
  });
});
