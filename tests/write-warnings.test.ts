import { describe, expect, it, vi } from "vitest";
import { getDb } from "@/lib/db";
import { sha256Hex } from "@/lib/crypto";
import { createApiKeyDb } from "./helpers/api-key-db";
import {
  FULL_TOKEN,
  getWorldSdkMock,
  request,
  useAbuseMocks,
} from "./helpers/abuse-harness";

vi.mock("@/lib/world-db", () => ({
  resolveWorldDatabase: vi.fn(),
  getWorldSdk: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  getDb: vi.fn(),
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn(),
  uid: vi.fn(() => "mock-uid"),
  newWorldId: vi.fn(() => "w_00000000000000000000000001"),
  now: vi.fn(() => "2026-01-01T00:00:00.000Z"),
}));

useAbuseMocks();

const path = "/worlds/w_00000000000000000000000001/import";
const TURTLE = '<http://example.org/a> <http://example.org/name> "A" .';

const warning = {
  focusNode: "http://example.org/a",
  path: "http://example.org/age",
  constraint: "MinCount",
  message: "Less than 1 values",
  severity: "Warning",
};

/** importReporting imports TURTLE as `token`, with the SDK reporting `result`. */
async function importReporting(result: unknown, token = FULL_TOKEN) {
  getWorldSdkMock.mockResolvedValue({
    import: vi.fn().mockResolvedValue(result),
  } as never);
  const res = await request(token, path, {
    method: "POST",
    body: JSON.stringify({ data: TURTLE }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

describe("import warnings", () => {
  it("lists the warnings the write added", async () => {
    expect(await importReporting({ warnings: [warning] })).toEqual({
      imported: { quads: 1, chunks: 0 },
      warningCount: 1,
      warnings: [warning],
    });
  });

  it("leaves the fields out when there are none", async () => {
    for (const result of [undefined, {}, { warnings: [] }]) {
      expect(await importReporting(result)).toEqual({
        imported: { quads: 1, chunks: 0 },
      });
    }
  });

  it("calls a warning without a severity a Warning, and shortens long texts", async () => {
    const { severity: _, ...bare } = warning;
    const long = "x".repeat(600);
    const body = await importReporting({
      warnings: [
        { ...bare, message: long, value: long, path: long, shape: long },
      ],
    });
    const [listed] = body.warnings as Record<string, string>[];
    expect(listed.severity).toBe("Warning");
    for (const field of ["message", "value", "path", "shape"]) {
      expect(listed[field]).toBe(`${"x".repeat(500)}…`);
    }
  });

  it("lists at most 20, and counts them all", async () => {
    const body = await importReporting({
      warnings: Array.from({ length: 25 }, () => warning),
    });
    expect(body.warningCount).toBe(25);
    expect(body.warnings).toHaveLength(20);
  });

  it("only counts them for a key without data:read", async () => {
    const writeOnly = "test-write-only-token";
    vi.mocked(getDb).mockReturnValue(
      createApiKeyDb({
        [await sha256Hex(writeOnly)]: {
          namespace: "ns",
          world_id: null,
          scopes: '["data:write"]',
        },
      }) as never,
    );
    expect(await importReporting({ warnings: [warning] }, writeOnly)).toEqual({
      imported: { quads: 1, chunks: 0 },
      warningCount: 1,
    });
  });
});

describe("SPARQL update warnings", () => {
  const sparqlPath = "/worlds/w_00000000000000000000000001/sparql";
  const update = async (response: unknown) => {
    getWorldSdkMock.mockResolvedValue({
      sparql: vi.fn().mockResolvedValue(response),
    } as never);
    const res = await request(FULL_TOKEN, sparqlPath, {
      method: "POST",
      body: JSON.stringify({ query: "INSERT DATA { <urn:a> <urn:b> 1 }" }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };

  it("lists the warnings the update added", async () => {
    expect(await update({ kind: "void", warnings: [warning] })).toEqual({
      ok: true,
      warningCount: 1,
      warnings: [warning],
    });
  });

  it("leaves the fields out when there are none", async () => {
    expect(await update({ kind: "void" })).toEqual({ ok: true });
  });
});
