import { beforeEach, describe, expect, it } from "vitest";
import {
  addWorld,
  call,
  db,
  flush,
  FOREIGN,
  MISSING,
  useUsageDb,
  WORLD,
} from "./helpers/world-usage-harness";

useUsageDb(); // the clock stands at noon UTC on 2026-12-04

function addUsage(worldId: string, day: string, counts = [1, 0, 0, 0]) {
  db.raw
    .prepare("INSERT INTO world_usage VALUES (?, ?, ?, ?, ?, ?, '')")
    .run(worldId, day, ...counts);
}

const PATH = `/worlds/${WORLD}/usage`;
const NAMESPACE_PATH = "/admin/namespaces/ns/usage";
const get = async (path: string, token: string | null = "ns-key") => {
  const res = await call(path, token);
  return { status: res.status, body: (await res.json()) as any };
};
const setState = (state: string) =>
  db.raw.prepare("UPDATE worlds SET state = ?").run(state);

describe("who may read a world's usage", () => {
  const FORBIDDEN = { error: { code: "FORBIDDEN" } };
  const NOT_FOUND = { error: { code: "NOT_FOUND" } };
  const UNAUTHORIZED = { error: { code: "UNAUTHORIZED" } };
  const OK = { worldId: WORLD, total: { requests: 1 } };

  beforeEach(() => addUsage(WORLD, "2026-12-04"));

  it.each([
    ["the world's own key", "world-key", 200, OK],
    ["a key of its namespace", "ns-key", 200, OK],
    ["a key that can only read", "read-key", 200, OK],
    ["the admin key", "admin-token", 200, OK],
    ["a key without data:read", "write-key", 403, FORBIDDEN],
    ["another world's key", "sibling-key", 403, FORBIDDEN],
    ["another namespace's key", "other-key", 403, FORBIDDEN],
    ["an unknown key", "no-such-key", 401, UNAUTHORIZED],
    ["no key", null, 401, UNAUTHORIZED],
  ])("%s", async (_who, token, status, body) => {
    expect(await get(PATH, token)).toMatchObject({ status, body });
    // A suspended world answers the same.
    setState("suspended");
    expect(await get(PATH, token)).toMatchObject({ status, body });
    // A deleted world is gone for everyone but the platform.
    setState("deleted");
    const gone = status === 401 ? 401 : token === "admin-token" ? 200 : 404;
    expect((await get(PATH, token)).status).toBe(gone);
  });

  it.each(["ns-key", "other-key", "world-key", "admin-token", null])(
    "a world that doesn't exist, with %s",
    async (token) => {
      expect(await get(`/worlds/${MISSING}/usage`, token)).toMatchObject(
        token === null
          ? { status: 401, body: UNAUTHORIZED }
          : { status: 404, body: NOT_FOUND },
      );
    },
  );

  it.each([
    ["sibling-key", WORLD],
    ["other-key", WORLD],
    ["ns-key", FOREIGN],
    ["ns-key", MISSING],
    ["write-key", WORLD],
    ["no-such-key", WORLD],
    [null, WORLD],
    [null, MISSING],
  ])("refuses %s on %s as export does", async (token, worldId) => {
    const refused = await get(`/worlds/${worldId}/usage`, token);
    const exported = await get(`/worlds/${worldId}/export`, token);
    expect(refused.status).toBeGreaterThanOrEqual(401);
    expect(refused.status).toBe(exported.status);
    expect(refused.body.error.code).toBe(exported.body.error.code);
  });

  it("says nothing about the window to a refused caller", async () => {
    expect((await get(`${PATH}?from=nonsense`, "other-key")).status).toBe(403);
    expect((await get(`${PATH}?from=nonsense`, null)).status).toBe(401);
  });
});

describe("a world's usage", () => {
  it("is summed, per day, for the last 30 days by default", async () => {
    addUsage(WORLD, "2026-11-04", [1000, 0, 0, 0]);
    addUsage(WORLD, "2026-11-05", [1, 2, 3, 4]);
    addUsage(WORLD, "2026-12-04", [10, 20, 30, 40]);
    addUsage(FOREIGN, "2026-12-04", [5000, 0, 0, 0]);
    expect(await get(PATH)).toEqual({
      status: 200,
      body: {
        worldId: WORLD,
        from: "2026-11-05",
        to: "2026-12-04",
        total: {
          requests: 11,
          sparqlRuns: 22,
          quadsImported: 33,
          quadsExported: 44,
        },
        days: [
          {
            day: "2026-11-05",
            requests: 1,
            sparqlRuns: 2,
            quadsImported: 3,
            quadsExported: 4,
          },
          {
            day: "2026-12-04",
            requests: 10,
            sparqlRuns: 20,
            quadsImported: 30,
            quadsExported: 40,
          },
        ],
      },
    });
  });

  it("is zero without usage", async () => {
    const { body } = await get(PATH);
    expect([body.total.requests, body.days]).toEqual([0, []]);
  });

  it("shows real calls once they are stored, and not its own reads", async () => {
    await call(`/worlds/${WORLD}/sparql`, "ns-key", { query: "ASK {}" });
    await get(PATH);
    await flush();
    const { body } = await get(PATH);
    expect(body.total).toMatchObject({ requests: 1, sparqlRuns: 1 });
  });

  it.each([
    ["from=2026-12-01", "2026-12-01", "2026-12-04"],
    ["to=2026-03-01", "2026-01-31", "2026-03-01"],
    ["from=2024-02-29&to=2024-02-29", "2024-02-29", "2024-02-29"],
    ["from=2025-10-31", "2025-10-31", "2026-12-04"], // 400 days
  ])("takes the window %s, both ends included", async (asked, from, to) => {
    for (const day of new Set([from, to])) addUsage(WORLD, day);
    const { body } = await get(`${PATH}?${asked}`);
    expect([body.from, body.to]).toEqual([from, to]);
    expect(body.days).toHaveLength(new Set([from, to]).size);
  });

  it.each([
    ["from=yesterday", "from must be a date in the form YYYY-MM-DD"],
    ["to=2026-12-04T00:00:00Z", "to must be a date in the form YYYY-MM-DD"],
    ["from=2026-02-30", "from must be a date in the form YYYY-MM-DD"],
    ["from=2026-13-01", "from must be a date in the form YYYY-MM-DD"],
    ["to=", "to must be a date in the form YYYY-MM-DD"],
    ["from=2026-12-04&to=2026-12-03", "from must not be after to"],
    ["from=2025-10-30", "The window can have at most 400 days"],
  ])("refuses the window %s", async (asked, message) => {
    const error = { code: "INVALID_ARGUMENT", retryable: false, message };
    const refused = { status: 400, body: { error } };
    expect(await get(`${PATH}?${asked}`)).toEqual(refused);
    expect(await get(`${NAMESPACE_PATH}?${asked}`, "admin-token")).toEqual(
      refused,
    );
  });
});

describe("a namespace's usage", () => {
  it("sums its worlds per day, deleted ones included", async () => {
    const DELETED = "w_00000000000000000000000003";
    addWorld(DELETED, "ns", "deleted");
    addUsage(WORLD, "2026-12-03", [1, 2, 3, 4]);
    addUsage(WORLD, "2026-12-04", [1, 0, 0, 0]);
    addUsage(DELETED, "2026-12-03", [10, 20, 30, 40]);
    addUsage(FOREIGN, "2026-12-03", [5000, 0, 0, 0]);
    const { status, body } = await get(NAMESPACE_PATH, "admin-token");
    expect([status, body.namespace, body.worldId]).toEqual([
      200,
      "ns",
      undefined,
    ]);
    expect(body.total.requests).toBe(12);
    expect(body.days.map((day: object) => Object.values(day))).toEqual([
      ["2026-12-03", 11, 22, 33, 44],
      ["2026-12-04", 1, 0, 0, 0],
    ]);
  });

  it.each(["ns-key", "world-key", "other-key", null])(
    "is refused to %s",
    async (token) => {
      expect(await get(NAMESPACE_PATH, token)).toEqual({
        status: 403,
        body: {
          error: {
            code: "FORBIDDEN",
            retryable: false,
            message: "Admin key required",
          },
        },
      });
    },
  );
});
