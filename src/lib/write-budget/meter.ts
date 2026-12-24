import type { D1DatabaseLike } from "@wazootech/worlds-cloudflare";
import { addPending, budgetActive } from "./state";

type D1Database = import("@cloudflare/workers-types").D1Database;

type Statement = ReturnType<D1Database["prepare"]>;

function rowsWritten(result: unknown): number {
  const meta = (result as { meta?: { rows_written?: number } } | null)?.meta;
  return Number(meta?.rows_written ?? 0);
}

/**
 * SETUP finds what the engine runs to set up or repair a database: tables,
 * indexes, its own records and the search index. Values of a customer are
 * bound, never part of the text, so they can't make a write look like this.
 */
const SETUP =
  /^\s*(CREATE|ALTER|DROP|(INSERT( OR IGNORE)? INTO|UPDATE|DELETE FROM)\s+(worlds_data_plane_|chunks_fts\b))/i;

/**
 * meterDatabase wraps the D1 binding the data plane uses and adds up the
 * `meta.rows_written` of everything it executes (index writes included) under
 * the namespace. flushWriteUsage stores the totals. Without a namespace it
 * counts nothing: the rows are not in our database. onError sees each failure.
 *
 * Setup counts for nobody. All worlds share the database, so its rows would go
 * to whoever opens it first, though they are about everyone's facts.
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
  const real = new WeakMap<object, { statement: Statement; setup: boolean }>();
  const wrap = (statement: Statement, setup: boolean): Statement => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), setup),
      all: async () => {
        const result = await watched(() => statement.all());
        if (!setup) add(rowsWritten(result));
        return result;
      },
      run: async () => {
        const result = await watched(() => statement.run());
        if (!setup) add(rowsWritten(result));
        return result;
      },
      first: (...args: unknown[]) =>
        (statement.first as (...a: unknown[]) => unknown)(...args),
      raw: (...args: unknown[]) =>
        (statement.raw as (...a: unknown[]) => unknown)(...args),
    } as unknown as Statement;
    real.set(wrapped as object, { statement, setup });
    return wrapped;
  };
  return {
    prepare: (sql: string) => wrap(db.prepare(sql), SETUP.test(sql)),
    batch: async (statements: Statement[]) => {
      const batch = statements.map(
        (s) => real.get(s as object)?.statement ?? s,
      );
      if (guard) batch.unshift(guard);
      const results = await watched(() => db.batch(batch));
      if (guard) results.shift();
      results.forEach((result, i) => {
        if (!real.get(statements[i] as object)?.setup) add(rowsWritten(result));
      });
      return results;
    },
    exec: (sql: string) => db.exec(sql),
    dump: () => db.dump(),
  } as unknown as D1DatabaseLike;
}
