import type { Env } from "@/env";

type D1Database = Env["DB"];
/** A prepared D1 statement. */
export type Statement = ReturnType<D1Database["prepare"]>;
/** What a statement says, which D1's own statements don't show. */
export type Known = { sql: string; args: unknown[] };

/**
 * observeDatabase wraps a D1 binding so that `batch` handles every batch, with
 * the text of its statements. The engine writes facts and chunks in batches
 * only. `read` runs before each single statement.
 */
export function observeDatabase(
  db: D1Database,
  batch: (statements: Statement[], known: Known[]) => Promise<unknown[]>,
  read: () => Promise<void> = async () => {},
): D1Database {
  const seen = new WeakMap<object, Known & { statement: Statement }>();
  const wrap = (statement: Statement, sql: string, args: unknown[]) => {
    const run =
      (method: "all" | "run" | "first" | "raw") =>
      async (...options: unknown[]) => {
        await read();
        const call = statement[method] as (...a: unknown[]) => unknown;
        return call.apply(statement, options);
      };
    const wrapped = {
      bind: (...values: unknown[]) =>
        wrap(statement.bind(...values), sql, values),
      all: run("all"),
      run: run("run"),
      first: run("first"),
      raw: run("raw"),
    } as unknown as Statement;
    seen.set(wrapped, { statement, sql, args });
    return wrapped;
  };
  return {
    prepare: (sql: string) => wrap(db.prepare(sql), sql, []),
    batch: (statements: Statement[]) =>
      batch(
        statements.map((s) => seen.get(s)?.statement ?? s),
        statements.map((s) => seen.get(s) ?? { sql: "", args: [] }),
      ),
    exec: (sql: string) => db.exec(sql),
    dump: () => db.dump(),
  } as unknown as D1Database;
}
