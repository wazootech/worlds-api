import { type FactsDatabase } from "@/lib/fact-store/types";
import { WorldDatabaseUnavailableError } from "@/lib/fact-store/unavailable";
import { ConnectorFailure } from "./answer";
import { type Statement, toArgument } from "./arguments";
import type { ConnectorClient } from "./client";
import { isRead, ResultReader } from "./read";
import type { Result, Row } from "./results";
import { runWrite } from "./write";

const REASONS: Partial<
  Record<ConnectorFailure["code"], WorldDatabaseUnavailableError["reason"]>
> = { UNKNOWN: "unknown", BUSY: "busy", ANSWER_TOO_LARGE: "tooLarge" };

/**
 * asDatabaseError turns a failure into what users of a D1 binding expect. A read
 * without an answer changed nothing, so it isn't `unknown` as a write is.
 */
export function asDatabaseError(error: unknown, isReading = false): unknown {
  if (!(error instanceof ConnectorFailure)) return error;
  if (error.code === "DATABASE_ERROR") {
    return new Error(`D1_ERROR: ${error.message}`, { cause: error });
  }
  const { code, limit } = error;
  const known = isReading && code === "UNKNOWN" ? undefined : REASONS[code];
  const reason = known ?? (limit ? "limit" : "unreachable");
  return new WorldDatabaseUnavailableError(reason, { cause: error, limit });
}

/** ConnectedStatement does what a D1PreparedStatement does. */
class ConnectedStatement implements Statement {
  constructor(
    private readonly database: ConnectorDatabase,
    readonly sql: string,
    readonly args: Statement["args"] = [],
  ) {}

  bind(...values: unknown[]) {
    return new ConnectedStatement(
      this.database,
      this.sql,
      values.map(toArgument),
    );
  }

  all(): Promise<Result> {
    return this.database.one(this);
  }

  run(): Promise<Result> {
    return this.all();
  }

  async first(column?: string): Promise<unknown> {
    const [row] = (await this.all()).results;
    if (!row) return null;
    if (column === undefined) return row;
    if (Object.hasOwn(row, column)) return row[column];
    throw new Error("D1_COLUMN_NOTFOUND: Column not found");
  }

  async raw(options?: { columnNames?: boolean }): Promise<unknown[][]> {
    const { results } = await this.all();
    const names = Object.keys(results[0] ?? {});
    const rows = results.map((row: Row) => Object.values(row));
    return options?.columnNames ? [names, ...rows] : rows;
  }
}

/** ConnectorDatabase does what a D1 binding does, through a connector. */
class ConnectorDatabase {
  private readonly reader: ResultReader;

  constructor(private readonly client: ConnectorClient) {
    this.reader = new ResultReader(client);
  }

  prepare(sql: string) {
    return new ConnectedStatement(this, sql);
  }

  async one(statement: Statement): Promise<Result> {
    const isReading = isRead(statement.sql);
    try {
      if (isReading) return await this.reader.one(statement);
      const results = await runWrite(this.client, [statement]);
      if (results) return results[0];
    } catch (error) {
      throw asDatabaseError(error, isReading);
    }
    // It ran, but a caller may need what it returned or changed.
    throw new WorldDatabaseUnavailableError("unknown");
  }

  /** When an answer was lost, the results have no `meta.changes`. */
  async batch(statements: Statement[]): Promise<Result[]> {
    if (statements.length === 0) return [];
    const isReading = statements.every(({ sql }) => isRead(sql));
    try {
      if (isReading) {
        return await this.reader.all(statements);
      }
      const results = await runWrite(this.client, statements);
      const unknown = { success: true, results: [], meta: {} };
      return results ?? statements.map(() => unknown as unknown as Result);
    } catch (error) {
      throw asDatabaseError(error, isReading);
    }
  }
}

/** connectorDatabase makes the database that a world's engine works on. */
export function connectorDatabase(client: ConnectorClient): FactsDatabase {
  return new ConnectorDatabase(client) as unknown as FactsDatabase;
}
