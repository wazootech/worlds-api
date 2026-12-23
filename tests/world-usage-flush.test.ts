import { describe, expect, it, vi } from "vitest";
import worker from "@/index";
import {
  call,
  db,
  envOf,
  executionCtx,
  flush,
  storedUsage,
  useUsageDb,
  WORLD,
} from "./helpers/world-usage-harness";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useUsageDb();

const DAY = "2026-12-04";

/** The database with its own `batch`, except for the one that sets it up. */
const envWithBatch = (batch: (statements: any[]) => Promise<unknown>) =>
  envOf({
    DB: {
      ...db,
      batch: (statements: any[]) =>
        statements[0].__sql.startsWith("CREATE TABLE")
          ? db.batch(statements)
          : batch(statements),
    },
  });

/** One counted read. */
const count = (env = envOf(), ctx = executionCtx().ctx) =>
  call(`/worlds/${WORLD}/export`, "ns-key", undefined, env, ctx);

describe("counting stays off the response path", () => {
  it("answers before D1 is asked, and when its batch never settles", async () => {
    const batch = vi.fn(() => new Promise<never>(() => {}));
    const env = envWithBatch(batch);
    const { ctx, waiting } = executionCtx();
    // The fake clock stands still, so an answer that waited would never come.
    expect((await count(env, ctx)).status).toBe(200);
    expect(batch).not.toHaveBeenCalled();
    expect(waiting).toHaveLength(1);

    await flush();
    expect(batch).toHaveBeenCalledOnce();
    expect((await count(env)).status).toBe(200);
    // The hanging flush doesn't hold up the next one either.
    await flush();
    expect(batch).toHaveBeenCalledTimes(2);
  });

  it("answers the same when D1 refuses the batch, and doesn't retry it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const batch = vi.fn().mockRejectedValue(new Error("D1 unavailable"));
    const { ctx, waiting } = executionCtx();
    const res = await count(envWithBatch(batch), ctx);
    expect([res.status, await res.json()]).toEqual([200, { quads: [] }]);
    await flush();
    await expect(Promise.all(waiting)).resolves.toBeDefined();
    expect(warn).toHaveBeenCalledOnce();

    await count();
    await flush();
    expect(storedUsage()).toEqual([[DAY, 1, 0, 0, 0]]); // the first is lost
  });

  it("works without an execution context, and doesn't hold the process", async () => {
    const timer = vi.spyOn(globalThis, "setTimeout");
    expect((await count(envOf(), null)).status).toBe(200);
    const scheduled = timer.mock.calls.findIndex(([, ms]) => ms === 10_000);
    expect(timer.mock.results[scheduled].value.hasRef()).toBe(false);
    await flush();
    expect(storedUsage()).toEqual([[DAY, 1, 0, 0, 0]]);
  });
});

describe("the flush", () => {
  it("runs once for the calls of 10 seconds", async () => {
    const batch = vi.fn((statements: any[]) => db.batch(statements));
    const env = envWithBatch(batch);
    const { ctx, waiting } = executionCtx();
    for (let i = 0; i < 5; i++) await count(env, ctx);
    expect(waiting).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(batch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(batch).toHaveBeenCalledOnce();
    expect(batch.mock.calls[0][0]).toHaveLength(1);
    expect(storedUsage()).toEqual([[DAY, 5, 0, 0, 0]]);

    await vi.advanceTimersByTimeAsync(60_000); // idle: nothing more is written
    expect(batch).toHaveBeenCalledOnce();
  });

  it("is scheduled again when the request that had it was cut off", async () => {
    // As if Workers cancelled the first request: its timer never fires.
    const timer = vi.spyOn(globalThis, "setTimeout");
    timer.mockImplementationOnce(() => ({}) as any);
    await count();
    vi.setSystemTime(Date.now() + 19_000);
    const early = executionCtx();
    await count(envOf(), early.ctx);
    expect(early.waiting).toHaveLength(0);

    vi.setSystemTime(Date.now() + 1_000);
    await count();
    await flush();
    expect(storedUsage()).toEqual([[DAY, 3, 0, 0, 0]]);
  });

  it("stores each call under its own UTC day", async () => {
    vi.setSystemTime(new Date("2026-12-04T23:59:58.000Z"));
    await count();
    vi.setSystemTime(new Date("2026-12-05T00:00:01.000Z"));
    await count();
    await count();
    await flush();
    expect(storedUsage()).toEqual([
      ["2026-12-04", 1, 0, 0, 0],
      ["2026-12-05", 2, 0, 0, 0],
    ]);
  });

  it("brings back no row of a world that was deleted in the meantime", async () => {
    await count();
    db.raw.exec(`UPDATE worlds SET state = 'deleted'`);
    await flush();
    expect(storedUsage()).toEqual([]);
  });
});

describe("pruning", () => {
  const sweep = async (env: any) => {
    const { ctx, waiting } = executionCtx();
    await worker.scheduled({}, env, ctx);
    await Promise.all(waiting);
  };
  const addDay = (day: string) =>
    db.raw
      .prepare(
        "INSERT INTO world_usage (world_id, day, requests, update_time) VALUES (?, ?, 1, '')",
      )
      .run(WORLD, day);

  it("keeps 400 days, today included", async () => {
    addDay("2025-10-31"); // 399 days before 2026-12-04
    addDay("2025-10-30");
    addDay("2024-01-01");
    await sweep(envOf());
    expect(storedUsage().map(([day]) => day)).toEqual(["2025-10-31"]);
  });

  it("doesn't keep the purge sweep from running when it fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.raw.exec(
      "UPDATE worlds SET state = 'deleted', expire_time = '2000-01-01T00:00:00.000Z'",
    );
    const prepare = (sql: string) => {
      if (sql.includes("WHERE day <")) throw new Error("D1 unavailable");
      return db.prepare(sql);
    };
    await sweep(envOf({ DB: { ...db, prepare } }));
    expect(db.raw.prepare("SELECT purge_status FROM worlds").all()).toEqual([
      { purge_status: "purged" },
      { purge_status: "purged" },
    ]);
  });
});
