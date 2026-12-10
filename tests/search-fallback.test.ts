import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/app";
import type { Env } from "@/env";
import { getWorldSdk, resolveWorldDatabase } from "@/lib/world-db";
import { createSqliteD1, type SqliteD1 } from "./helpers/sqlite-d1";
import { readJson } from "./helpers/json";

// The fallback query runs on real SQLite; only the search engine is a mock.
vi.mock("@/lib/world-db", () => ({
  resolveWorldDatabase: vi.fn(),
  getWorldSdk: vi.fn(),
}));

const WORLD = "w_00000000000000000000000001";
const OTHER_WORLD = "w_00000000000000000000000002";
const TOO_MANY = "D1_ERROR: too many SQL variables at offset 9: SQLITE_ERROR";

let db: SqliteD1;
let boundCounts: number[];
let warn: ReturnType<typeof vi.spyOn>;

/** D1 refuses a statement with more than 100 bound parameters; SQLite does not. */
function withD1ParameterLimit(database: SqliteD1) {
  return {
    prepare: (sql: string) => ({
      bind: (...values: unknown[]) => {
        boundCounts.push(values.length);
        if (values.length > 100) throw new Error(TOO_MANY);
        return database.prepare(sql).bind(...values);
      },
    }),
  };
}

function addQuad(worldId: string, s: string, p: string, o: string, g = "") {
  db.raw
    .prepare("INSERT INTO quads (world_id, s, p, o, g) VALUES (?, ?, ?, ?, ?)")
    .run(worldId, s, p, o, g);
}

function engineFailsWith(error: unknown) {
  vi.mocked(getWorldSdk).mockResolvedValue({
    search: vi.fn().mockRejectedValue(error),
  } as never);
}

async function search(filter?: unknown, query = "bagels", limit = 100) {
  const res = await app.request(
    `/worlds/${WORLD}/search`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer test-admin-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({ query, limit, ...(filter ? { filter } : {}) }),
    },
    {
      DB: withD1ParameterLimit(db),
      WORLDS_API_ADMIN_KEY: "test-admin-key",
      RATE_LIMIT_RPM: "0",
    } as unknown as Env,
    {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext,
  );
  expect(res.status).toBe(200);
  const body = await readJson<{
    mode: string;
    results: Array<{ subject: string }>;
  }>(res);
  expect(body.mode).toBe("fallback");
  return body.results.map((result) => result.subject);
}

const subjects = (count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => `urn:s${from + i}`);

beforeEach(() => {
  db = createSqliteD1();
  db.raw.exec(
    "CREATE TABLE quads (world_id TEXT NOT NULL, s TEXT NOT NULL, p TEXT NOT NULL, o TEXT NOT NULL, g TEXT NOT NULL)",
  );
  boundCounts = [];
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(resolveWorldDatabase).mockResolvedValue({
    worldId: WORLD,
    namespace: "ns",
    topK: 5,
    minScore: 0,
  } as never);
  engineFailsWith(new Error(TOO_MANY));
});

afterEach(() => vi.restoreAllMocks());

describe("search fallback filter", () => {
  beforeEach(() => {
    addQuad(WORLD, "urn:a", "urn:p1", "bagels", "");
    addQuad(WORLD, "urn:b", "urn:p2", "bagels", "urn:g1");
    addQuad(WORLD, "urn:c", "urn:p3", "bagels", "urn:g2");
    addQuad(OTHER_WORLD, "urn:a", "urn:p1", "bagels", "");
  });

  it.each([
    [{ include: { subjects: ["urn:a", "urn:c"] } }, ["urn:a", "urn:c"]],
    [{ include: { predicates: ["urn:p2"] } }, ["urn:b"]],
    [{ include: { graphs: ["urn:g2"] } }, ["urn:c"]],
    [{ exclude: { subjects: ["urn:a", "urn:c"] } }, ["urn:b"]],
    [{ exclude: { predicates: ["urn:p2"] } }, ["urn:a", "urn:c"]],
    [{ exclude: { graphs: ["urn:g2"] } }, ["urn:a", "urn:b"]],
    // The default graph is the empty string.
    [{ include: { graphs: [""] } }, ["urn:a"]],
    // Every list applies at once.
    [
      {
        include: { subjects: ["urn:a", "urn:b"], graphs: ["", "urn:g1"] },
        exclude: { predicates: ["urn:p1"] },
      },
      ["urn:b"],
    ],
    // As in the engine, an empty list does not filter.
    [
      { include: { subjects: [] }, exclude: { graphs: [] } },
      ["urn:a", "urn:b", "urn:c"],
    ],
    [undefined, ["urn:a", "urn:b", "urn:c"]],
  ])("applies %j", async (filter, expected) => {
    expect(await search(filter)).toEqual(expected);
  });

  it("filters before it applies the limit", async () => {
    const filter = { include: { subjects: ["urn:c"] } };
    expect(await search(filter, "bagels", 1)).toEqual(["urn:c"]);
  });
});

describe("search fallback with more than 100 filter values", () => {
  beforeEach(() => {
    for (const subject of subjects(300)) {
      addQuad(WORLD, subject, "urn:p", "bagels");
    }
  });

  it("keeps to a long include list", async () => {
    const allowed = subjects(150, 150);
    const found = await search({ include: { subjects: allowed } });
    expect(found).toHaveLength(100);
    expect(found.filter((s) => !allowed.includes(s))).toEqual([]);
  });

  it("leaves out a long exclude list", async () => {
    const found = await search({ exclude: { subjects: subjects(250) } });
    expect(found.sort()).toEqual(subjects(50, 250).sort());
  });

  it("binds one parameter for each list", async () => {
    const lists = {
      subjects: subjects(150),
      predicates: subjects(150),
      graphs: subjects(150),
    };
    await search({ include: lists, exclude: lists });
    expect(boundCounts).toEqual([11]);
  });
});

describe("search fallback log", () => {
  const logged = () => JSON.stringify(warn.mock.calls);

  it("says why the engine failed", async () => {
    await search();
    expect(warn).toHaveBeenCalledWith(
      "search engine failed; using the fallback query",
      { worldId: WORLD, error: "Error", reason: TOO_MANY },
    );
  });

  it("leaves out the query text, filter values and key", async () => {
    engineFailsWith(
      new Error('fts5: syntax error near "Secret": urn:hidden:subject, no:g'),
    );
    await search(
      {
        include: { subjects: ["urn:hidden:subject"] },
        exclude: { graphs: ["no:g"] },
      },
      "my secret plans",
    );
    expect(logged()).toContain("fts5: syntax error near");
    expect(logged()).not.toMatch(/secret|hidden|no:g|test-admin-key/i);
  });

  it("accepts a thrown value that is not an Error", async () => {
    engineFailsWith("boom");
    await search();
    expect(warn).toHaveBeenCalledWith(expect.any(String), {
      worldId: WORLD,
      error: "string",
      reason: "boom",
    });
  });
});
