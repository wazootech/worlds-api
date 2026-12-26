import type { Env } from "@/env";
import { db, makeEnv } from "./byok-cleanup-harness";
import type { SqliteD1 } from "./sqlite-d1";

type Statement = {
  __sql: string;
  bind(...values: unknown[]): Statement;
  all(): Promise<unknown>;
  first(): Promise<unknown>;
};

/**
 * Gate stands between the engine and the quads. While it is closed every read
 * of them waits, so a request stays inside the engine, holding its slot.
 */
export class Gate {
  private closed = false;
  failure?: Error;
  private reached = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly watchers: (() => void)[] = [];

  /** env returns the variables of a Worker whose database reads pass the gate. */
  env(overrides: Partial<Env> = {}): Env {
    return makeEnv({ DB: this.wrap(db), ...overrides });
  }

  /** wrap returns the database with its reads of quads behind the gate. */
  wrap(database: SqliteD1): Env["DB"] {
    const wrap = (statement: Statement): Statement => {
      const pass = async () => {
        if (/\bquads\b/.test(statement.__sql)) await this.pass();
      };
      return {
        ...statement,
        bind: (...values) => wrap(statement.bind(...values)),
        all: async () => (await pass(), statement.all()),
        first: async () => (await pass(), statement.first()),
      };
    };
    return {
      ...database,
      prepare: (sql: string) => wrap(database.prepare(sql) as Statement),
    } as unknown as Env["DB"];
  }

  /** close makes reads wait from now on, and counts them from zero. */
  close(): void {
    this.closed = true;
    this.reached = 0;
  }

  /** arrived resolves once that many reads have reached the gate since it closed. */
  async arrived(count: number): Promise<void> {
    while (this.reached < count) {
      await new Promise<void>((resolve) => this.watchers.push(resolve));
    }
  }

  open(): void {
    this.closed = false;
    for (const resolve of this.waiting.splice(0)) resolve();
  }

  private async pass(): Promise<void> {
    if (this.failure) throw this.failure;
    this.reached++;
    for (const resolve of this.watchers.splice(0)) resolve();
    if (this.closed) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
  }
}
