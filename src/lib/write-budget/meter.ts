import type { D1DatabaseLike } from "@wazootech/worlds-cloudflare";
import { addPending, budgetActive } from "./state";

type D1Database = import("@cloudflare/workers-types").D1Database;

type Statement = ReturnType<D1Database["prepare"]>;

function rowsWritten(result: unknown): number {
  const meta = (result as { meta?: { rows_written?: number } } | null)?.meta;
  return Number(meta?.rows_written ?? 0);
}

/**
 * meterDatabase wraps the D1 binding the data plane uses and adds up the
 * `meta.rows_written` of everything it executes (index writes included) under
 * the namespace. flushWriteUsage stores the totals. Without a namespace it
 * counts nothing: the rows are not in our database. onError sees each failure.
 */
export function meterDatabase(
  db: D1Database,
  namespace: string | null,
  guard?: Statement,
  onError?: (error: unknown) => void,
): D1DatabaseLike {
  const add = (rows: number) => {
    if (
      namespace !== null &&
      rows > 0 &&
      budgetActive.get(namespace) !== false
    ) {
      addPending(namespace, rows);
    }
  };
  const watched = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      onError?.(error);
      throw error;
    }
  };
  const real = new WeakMap<object, Statement>();
  const wrap = (statement: Statement): Statement => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      all: async () => {
        const result = await watched(() => statement.all());
        add(rowsWritten(result));
        return result;
      },
      run: async () => {
        const result = await watched(() => statement.run());
        add(rowsWritten(result));
        return result;
      },
      first: (...args: unknown[]) =>
        (statement.first as (...a: unknown[]) => unknown)(...args),
      raw: (...args: unknown[]) =>
        (statement.raw as (...a: unknown[]) => unknown)(...args),
    } as unknown as Statement;
    real.set(wrapped as object, statement);
    return wrapped;
  };
  return {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: async (statements: Statement[]) => {
      const batch = statements.map((s) => real.get(s as object) ?? s);
      if (guard) batch.unshift(guard);
      const results = await watched(() => db.batch(batch));
      if (guard) results.shift();
      for (const result of results) add(rowsWritten(result));
      return results;
    },
    exec: (sql: string) => db.exec(sql),
    dump: () => db.dump(),
  } as unknown as D1DatabaseLike;
}
