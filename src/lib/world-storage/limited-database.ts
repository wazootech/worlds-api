import type { Env } from "@/env";
import { StorageLimitError } from "./failure";
import { CHARGE, isRefusedCharge, RECORD, worldStorageLimit } from "./limits";
import { measureStale, type StorageOwner } from "./measure";
import { insertedBytes } from "./size";

type D1Database = Env["DB"];
type Statement = ReturnType<D1Database["prepare"]>;

/**
 * limitedDatabase wraps the D1 binding that the data plane writes a world with,
 * so that every batch is charged to the world's storage, whichever route it
 * comes from. A batch over a limit fails as a whole with StorageLimitError.
 * Deletes always pass. The engine writes quads and chunks in batches only.
 */
export function limitedDatabase(env: Env, owner: StorageOwner): D1Database {
  const db = env.DB;
  const known = new WeakMap<
    object,
    { statement: Statement; sql: string; args: unknown[] }
  >();
  const wrap = (statement: Statement, sql: string, args: unknown[]) => {
    const wrapped = {
      bind: (...values: unknown[]) =>
        wrap(statement.bind(...values), sql, values),
      all: () => statement.all(),
      run: () => statement.run(),
      first: (...names: unknown[]) =>
        (statement.first as (...a: unknown[]) => unknown)(...names),
      raw: (...options: unknown[]) =>
        (statement.raw as (...a: unknown[]) => unknown)(...options),
    } as unknown as Statement;
    known.set(wrapped, { statement, sql, args });
    return wrapped;
  };

  const chargeFor = (statements: Statement[]): Statement => {
    let bytes = 0;
    let limited = false;
    for (const statement of statements) {
      const { sql, args } = known.get(statement) ?? { sql: "", args: [] };
      const added = insertedBytes(sql, args);
      bytes += added.bytes;
      limited ||= added.limited;
    }
    return limited
      ? db
          .prepare(CHARGE)
          .bind(owner.worldId, owner.namespace, bytes, worldStorageLimit(env))
      : db.prepare(RECORD).bind(owner.worldId, bytes);
  };

  const batch = async (statements: Statement[]) => {
    const charged = [
      ...statements.map((s) => known.get(s)?.statement ?? s),
      chargeFor(statements),
    ];
    // What is stored may be less than what was charged, so count before
    // refusing: first this world, then the namespace's other worlds.
    for (const others of [false, true, undefined]) {
      try {
        return (await db.batch(charged)).slice(0, -1);
      } catch (error) {
        if (!isRefusedCharge(error)) throw error;
        if (others !== undefined) await measureStale(env, owner, others);
      }
    }
    throw new StorageLimitError();
  };

  return {
    prepare: (sql: string) => wrap(db.prepare(sql), sql, []),
    batch,
    exec: (sql: string) => db.exec(sql),
    dump: () => db.dump(),
  } as unknown as D1Database;
}
