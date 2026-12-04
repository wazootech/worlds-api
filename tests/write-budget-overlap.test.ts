import { describe, expect, it, vi } from "vitest";
import {
  flushWriteUsage,
  meterDatabase,
  rowsWrittenToday,
  writeBudgetRefusal,
} from "@/lib/write-budget";
import {
  envWith,
  fakeDatabase,
  NS,
  useBudgetDb,
} from "./helpers/write-budget-harness";

useBudgetDb();

/** Counts `rows` rows as written by the data plane. */
async function write(rows: number, namespace = NS) {
  const { database } = fakeDatabase(rows);
  await meterDatabase(database, namespace).prepare("INSERT ...").run();
}

/**
 * The environment with a database that holds every usage upsert until the test
 * settles it, so flushes of different requests can overlap. Each held store
 * runs the real SQL when it is let through.
 */
function holdStores(budget?: string) {
  const env = envWith(budget);
  const real = env.DB;
  const held: Array<{
    store: () => Promise<void>;
    storeUnheard: () => Promise<void>;
    fail: () => void;
  }> = [];
  const wrap = (statement: any) => ({
    bind: (...args: unknown[]) => wrap(statement.bind(...args)),
    first: () => statement.first(),
    run: () =>
      new Promise((resolve, reject) => {
        held.push({
          store: async () => resolve(await statement.run()),
          storeUnheard: async () => void (await statement.run()),
          fail: () => reject(new Error("D1 unavailable")),
        });
      }),
  });
  const prepare = (sql: string) =>
    sql.includes("INSERT INTO namespace_write_usage")
      ? wrap(real.prepare(sql))
      : real.prepare(sql);
  return { env: { ...env, DB: { prepare } } as any, held };
}

async function stored(namespace = NS): Promise<number> {
  const row = await envWith()
    .DB.prepare(
      "SELECT rows_written FROM namespace_write_usage WHERE namespace = ?",
    )
    .bind(namespace)
    .first();
  return Number(row?.rows_written ?? 0);
}

describe("overlapping flushes", () => {
  it("stores 15 rows as 15 when a second request flushes during the first", async () => {
    const { env, held } = holdStores();
    await write(10);
    const first = flushWriteUsage(env);
    await write(5);
    const second = flushWriteUsage(env);
    for (const { store } of held) await store();
    await Promise.all([first, second]);
    expect(await stored()).toBe(15);
  });

  it("stores 100 rows once when three requests flush at the same time", async () => {
    const { env, held } = holdStores();
    await write(100);
    const flushes = [1, 2, 3].map(() => flushWriteUsage(env));
    for (const { store } of held) await store();
    await Promise.all(flushes);
    expect(await stored()).toBe(100);
  });

  it("stores a namespace once when two flushes work through a list", async () => {
    const { env, held } = holdStores();
    await write(10, "a");
    await write(20, "b");
    const first = flushWriteUsage(env); // waits on a, b still to come
    const second = flushWriteUsage(env); // takes b
    await held[0].store();
    await held[1].store();
    await Promise.all([first, second]);
    expect(held).toHaveLength(2);
    expect([await stored("a"), await stored("b")]).toEqual([10, 20]);
  });

  it("keeps the rows of a failed flush, and those that arrived during it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { env, held } = holdStores();
    await write(10);
    const failing = flushWriteUsage(env);
    await write(5);
    held[0].fail();
    await expect(failing).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    expect(await stored()).toBe(0);
    expect(await rowsWrittenToday(env, NS)).toBe(15);

    const good = flushWriteUsage(env);
    await held[1].store();
    await good;
    expect(await stored()).toBe(15);
    expect(await rowsWrittenToday(env, NS)).toBe(15);
    await flushWriteUsage(env);
    expect(held).toHaveLength(2); // nothing is left to store
  });

  it("holds rows that arrive during a flush for the next one", async () => {
    const { env, held } = holdStores();
    await write(10);
    const first = flushWriteUsage(env);
    await write(5);
    await held[0].store();
    await first;
    expect(await stored()).toBe(10);
    expect(await rowsWrittenToday(env, NS)).toBe(15);
  });
});

describe("the budget check during a flush", () => {
  it("counts the rows being stored, and refuses", async () => {
    const { env, held } = holdStores("100");
    await write(100);
    const flush = flushWriteUsage(env);
    expect(await stored()).toBe(0);
    expect((await writeBudgetRefusal(env, NS))?.error.code).toBe(
      "WRITE_BUDGET_EXCEEDED",
    );
    expect(await writeBudgetRefusal(env, "other")).toBeNull();
    await held[0].store();
    await flush;
    expect(await rowsWrittenToday(env, NS)).toBe(100);
  });

  /** Runs `during` after the usage lookup read the table, before it answers. */
  function duringLookup(env: any, during: () => Promise<void>) {
    const { prepare } = env.DB;
    env.DB.prepare = (sql: string) =>
      sql.startsWith("SELECT rows_written")
        ? {
            bind: (...args: unknown[]) => ({
              first: async () => {
                const row = await prepare(sql)
                  .bind(...args)
                  .first();
                await during();
                return row;
              },
            }),
          }
        : prepare(sql);
  }

  it("does not miss rows whose store finishes during the lookup", async () => {
    const { env, held } = holdStores("100");
    await write(100);
    const flush = flushWriteUsage(env);
    duringLookup(env, async () => {
      await held[0].store();
      await flush;
    });
    expect(await writeBudgetRefusal(env, NS)).not.toBeNull();
  });

  it("does not miss rows written during the lookup", async () => {
    const { env } = holdStores("100");
    duringLookup(env, () => write(100));
    expect(await writeBudgetRefusal(env, NS)).not.toBeNull();
  });

  it("stops counting rows twice when the flushing request was cut off", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-04T12:00Z") });
    try {
      const { env, held } = holdStores("100");
      await write(60);
      void flushWriteUsage(env); // never hears back, though D1 stored it
      await held[0].storeUnheard();
      expect(await rowsWrittenToday(env, NS)).toBe(120);
      vi.setSystemTime(new Date("2026-12-04T12:01:01Z"));
      expect(await rowsWrittenToday(env, NS)).toBe(60);
    } finally {
      vi.useRealTimers();
    }
  });
});
