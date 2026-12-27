import { beforeEach, describe, expect, it, vi } from "vitest";
import { ResponseSize } from "@/routes/sparql/response-size";
import { materializeBindings } from "@/routes/sparql/helpers";
import {
  addWorld,
  executionCtx,
  http,
  makeEnv,
  sparql,
  useCleanupHarness,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";
import {
  connect,
  openTestStore,
  placeWorld,
  useConnectedDatabase,
} from "./helpers/connected-database";
import { readJson } from "./helpers/json";
import app from "@/app";

vi.mock("@/lib/fact-store/connected", () => ({
  openConnectedStore: (env: Parameters<typeof openTestStore>[0], id: string) =>
    openTestStore(env, id),
}));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
useCleanupHarness();
useConnectedDatabase();

const ALL = "SELECT ?s { ?s <urn:p> ?o }";
const HEADER = "X-Results-Truncated";

/** Stores this many facts in a world, each with its own subject. */
async function load(worldId: string, facts: number) {
  const data = Array.from(
    { length: facts },
    (_, i) => `<urn:${i}> <urn:p> 1 .`,
  );
  const res = await http(makeEnv(), "w-token", `/worlds/${worldId}/import`, {
    method: "POST",
    body: JSON.stringify({ data: data.join("\n") }),
  });
  expect(res.status).toBe(200);
}

/** The number of results in the answer, and what its header says. */
async function ask(worldId: string, query: string, maxResults?: string) {
  const env = makeEnv({ SPARQL_MAX_RESULTS: maxResults });
  const res = await sparql(env, worldId, query);
  expect(res.status).toBe(200);
  const body = await readJson<{
    head: { vars: string[] };
    results: { bindings: unknown[] };
  }>(res);
  expect(Object.keys(body).sort()).toEqual(["head", "results"]);
  expect(Object.keys(body.results)).toEqual(["bindings"]);
  return [body.results.bindings.length, res.headers.get(HEADER)];
}

describe.each([
  ["our database", WORLD_A],
  ["a connected account", WORLD_B],
])("a SELECT on a world in %s", (_, worldId) => {
  beforeEach(async () => {
    connect();
    await addWorld(WORLD_B, "ns-1");
    placeWorld(WORLD_B);
  });

  it("is complete with exactly 1,000 results", async () => {
    await load(worldId, 1_000);
    expect(await ask(worldId, ALL)).toEqual([1_000, null]);
  });

  it("says that results are missing with 1,001", async () => {
    await load(worldId, 1_001);
    expect(await ask(worldId, ALL)).toEqual([1_000, "true"]);
    expect(await ask(worldId, `${ALL} LIMIT 1001`)).toEqual([1_000, "true"]);
    // The query's own LIMIT asks for no more than it gets.
    expect(await ask(worldId, `${ALL} LIMIT 1000`)).toEqual([1_000, null]);
    expect(await ask(worldId, `${ALL} LIMIT 10`)).toEqual([10, null]);
    expect(await ask(worldId, `${ALL} OFFSET 1`)).toEqual([1_000, null]);
  });
});

describe("X-Results-Truncated", () => {
  it("follows SPARQL_MAX_RESULTS", async () => {
    await load(WORLD_A, 3);
    expect(await ask(WORLD_A, ALL, "2")).toEqual([2, "true"]);
    expect(await ask(WORLD_A, ALL, "3")).toEqual([3, null]);
  });

  it("can be read by a page in the Console", async () => {
    await load(WORLD_A, 2);
    const origin = "https://console.wazoo.dev";
    const res = await app.request(
      `/worlds/${WORLD_A}/sparql`,
      {
        method: "POST",
        headers: {
          origin,
          authorization: "Bearer w-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ query: ALL }),
      },
      makeEnv({ SPARQL_MAX_RESULTS: "1" }) as unknown as Record<
        string,
        unknown
      >,
      executionCtx,
    );
    expect(res.headers.get(HEADER)).toBe("true");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    expect(res.headers.get("Access-Control-Expose-Headers")).toBe(HEADER);
  });
});

describe("results that the engine streams", () => {
  it.each([
    [2, { rows: [0, 1], cut: false }, 2],
    [3, { rows: [0, 1], cut: true }, 3],
    [9, { rows: [0, 1], cut: true }, 3],
  ])(
    "reads one past the limit of 2, from %i",
    async (from, expected, reads) => {
      let read = 0;
      async function* stream() {
        while (read < from) yield read++;
      }
      // "0,1" is 3 bytes: the row past the limit doesn't count.
      const size = new ResponseSize(3);
      expect(await materializeBindings(stream(), 2, size)).toEqual(expected);
      expect(read).toBe(reads);
    },
  );
});
