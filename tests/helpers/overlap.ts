import type { Env } from "@/env";
import { db, makeEnv } from "./byok-cleanup-harness";

/** envWith is an env that runs `other` once, just before the statement with `sql`. */
export function envWith(sql: string, other: () => Promise<unknown>) {
  let pending = true;
  type Statement = ReturnType<typeof db.prepare>;
  const wrap = (statement: Statement): Statement => {
    const first =
      (method: "all" | "first" | "run") =>
      async (...args: unknown[]) => {
        if (pending) {
          pending = false;
          await other();
        }
        return statement[method](...args);
      };
    return {
      ...statement,
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      all: first("all"),
      first: first("first"),
      run: first("run"),
    };
  };
  const prepare = (text: string) =>
    text.includes(sql) ? wrap(db.prepare(text)) : db.prepare(text);
  const env = makeEnv({ DB: { ...db, prepare } as unknown as Env["DB"] });
  return { env, ran: () => !pending };
}
