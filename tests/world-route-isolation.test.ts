import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/app";
import { execute, getDb, queryOne } from "@/lib/db";
import { sha256Hex } from "@/lib/crypto";
import { createApiKeyDb } from "./helpers/api-key-db";
import {
  getWorldSdkMock,
  request,
  resolveWorldDatabaseMock,
  worldRef,
} from "./helpers/abuse-harness";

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

/** A route under /worlds/:worldId, as the app's router registers it. */
interface WorldOperation {
  method: string;
  path: string;
}

/** A key the test presents, and the namespace and world it is scoped to. */
interface KeyRow {
  namespace: string;
  world_id: string | null;
  scopes: string;
}

const ALL_SCOPES = '["data:read","data:write"]';
const OWNER: KeyRow = { namespace: "ns", world_id: null, scopes: ALL_SCOPES };
const FOREIGN_KEYS: Record<string, KeyRow> = {
  "a key from another namespace": {
    namespace: "other-namespace",
    world_id: null,
    scopes: ALL_SCOPES,
  },
  "a key scoped to another world": {
    namespace: "ns",
    world_id: "w_00000000000000000000000099",
    scopes: ALL_SCOPES,
  },
};

/** A body each route's schema accepts, so validation never answers first. */
const BODIES: Record<string, unknown> = {
  "PATCH /worlds/:worldId": { displayName: "renamed" },
  "POST /worlds/:worldId/import": { data: "<urn:a> <urn:b> <urn:c> ." },
  "POST /worlds/:worldId/mcp": { change: { kind: "drop" } },
  "POST /worlds/:worldId/search": { query: "anything" },
  "POST /worlds/:worldId/sparql": { query: "ASK { ?s ?p ?o }" },
  "POST /worlds/:worldId/provenance": { subject: "urn:a" },
};

/** Routes for the admin key only: the owner uses the platform for these. */
const PLATFORM_ROUTES = [
  "POST /worlds/:worldId/undelete",
  "POST /worlds/:worldId/suspend",
  "POST /worlds/:worldId/resume",
];

const worldRow = {
  stamp: "preview-version",
  world_id: worldRef.worldId,
  namespace: worldRef.namespace,
  state: "active",
  display_name: "World",
  embedding_model: worldRef.embeddingModel,
  chunk_size: worldRef.chunkSize,
  top_k: worldRef.topK,
  min_score: worldRef.minScore,
  delete_time: null,
  expire_time: null,
  purge_status: "none",
  purged_at: null,
  create_time: "2026-01-01T00:00:00Z",
  update_time: "2026-01-01T00:00:00Z",
};

/**
 * Every route the router serves under /worlds/:worldId, read from the router
 * itself so a route registered outside the OpenAPI document is covered too.
 */
function worldOperations(): WorldOperation[] {
  const seen = new Map<string, WorldOperation>();
  for (const { method, path } of app.routes) {
    if (method === "ALL" || !/^\/worlds\/:worldId(\/|$)/.test(path)) continue;
    seen.set(`${method} ${path}`, { method, path });
  }
  return [...seen.values()];
}

async function call(key: KeyRow, op: WorldOperation): Promise<Response> {
  const token = `token-${key.namespace}-${key.world_id}`;
  vi.mocked(getDb).mockReturnValue(
    createApiKeyDb({ [await sha256Hex(token)]: key }) as never,
  );
  const body = BODIES[`${op.method} ${op.path}`];
  const url = op.path.replace(":worldId", worldRef.worldId);
  return request(token, url, {
    method: op.method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const operations = worldOperations();

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(queryOne).mockResolvedValue(worldRow as never);
  resolveWorldDatabaseMock.mockResolvedValue(worldRef as never);
  getWorldSdkMock.mockResolvedValue({
    sparql: vi.fn().mockResolvedValue({ kind: "ask", data: { boolean: true } }),
    import: vi.fn().mockResolvedValue({}),
  } as never);
});

describe("world route isolation", () => {
  it("lists every world route the API serves", () => {
    expect(operations.length).toBeGreaterThanOrEqual(14);
  });

  it("keeps every world route to its own namespace and world", async () => {
    const failures: string[] = [];
    for (const op of operations) {
      for (const [name, key] of Object.entries(FOREIGN_KEYS)) {
        getWorldSdkMock.mockClear();
        vi.mocked(execute).mockClear();
        const res = await call(key, op);
        const reached = getWorldSdkMock.mock.calls.length > 0;
        const wrote = vi.mocked(execute).mock.calls.length > 0;
        if (![403, 404].includes(res.status) || reached || wrote) {
          failures.push(`${op.method} ${op.path}: ${name} got ${res.status}`);
        }
      }
      vi.mocked(execute).mockClear();
      const own = await call(OWNER, op);
      const wrong = PLATFORM_ROUTES.includes(`${op.method} ${op.path}`)
        ? own.status !== 403 || vi.mocked(execute).mock.calls.length > 0
        : [400, 401, 403, 404].includes(own.status);
      if (wrong) {
        failures.push(`${op.method} ${op.path}: the owner got ${own.status}`);
      }
    }
    expect(failures).toEqual([]);
  });
});
