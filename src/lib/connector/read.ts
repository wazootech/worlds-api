import { ConnectorFailure } from "./answer";
import { type Argument, type Statement, statementsBody } from "./arguments";
import type { ConnectorClient } from "./client";
import {
  checkRead,
  checkText,
  guardError,
  guardRead,
  guardText,
} from "./guard";
import { readPages } from "./pages";
import { type Result, resultOf, resultsOf } from "./results";
import { rowsAsJson, toRows } from "./row-text";
import type { CallOptions } from "./send";

/** The connector turns this many rows into JSON itself. */
const SMALL = 100;
/** Most bytes of them. It is far more than normal rows need. */
const MAX_SMALL = 1_000_000;
/**
 * A result up to this many bytes is one text. One character outside ASCII makes
 * the whole text cost the connector much more CPU, so the limit is then lower.
 */
const ONE_TEXT = { ascii: 500_000, other: 200_000 };
/** Stands for a result that doesn't fit in one text. It is no JSON. */
const TOO_LONG = "-";

/** Queries whose columns are remembered. Their SQL is mostly the same few. */
const MAX_REMEMBERED = 200;

/** isRead tells whether a statement surely writes nothing. */
export function isRead(sql: string): boolean {
  if (/^\s*(SELECT|EXPLAIN)\b/i.test(sql)) return true;
  if (/^\s*PRAGMA\b/i.test(sql)) return !sql.includes("=");
  return (
    /^\s*WITH\b/i.test(sql) && !/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)
  );
}

/** ResultReader reads results of any size, and remembers which can be large. */
export class ResultReader {
  /** The columns of queries that had more than SMALL rows, by their SQL. */
  private readonly columns = new Map<string, string[]>();

  constructor(readonly client: ConnectorClient) {}

  /** all runs statements that don't write, as they are and at one moment. */
  async all(
    statements: readonly Statement[],
    maxAnswer?: number,
  ): Promise<Result[]> {
    const body = statementsBody([guardRead(), ...statements]);
    const text = await this.send(body, { maxAnswer });
    const [guard, ...results] = resultsOf(text, statements.length + 1);
    checkRead(this.client.storage, guard.results);
    return results;
  }

  private async send(body: string, options: CallOptions): Promise<string> {
    try {
      return await this.client.call("POST", "/v1/read", body, options);
    } catch (error) {
      throw guardError(error);
    }
  }

  /** one runs a single statement that doesn't write. */
  async one(statement: Statement): Promise<Result> {
    const { args } = statement;
    const sql = statement.sql.trim().replace(/;$/, "");
    if (!/^(SELECT|WITH)\b/i.test(sql)) return (await this.all([statement]))[0];
    let columns = this.columns.get(sql);
    if (!columns) {
      const first = await this.firstRows(sql, args);
      if (first.whole) return first.result;
      columns = Object.keys(first.result.results[0]);
      if (this.columns.size >= MAX_REMEMBERED) this.columns.clear();
      this.columns.set(sql, columns);
    }
    const rows = rowsAsJson(sql, columns);
    const text = await this.text(
      `${rows} SELECT iif((SELECT total(octet_length(j) + 1) < iif(total(octet_length(j)) = total(length(j)),
          ${ONE_TEXT.ascii}, ${ONE_TEXT.other}) FROM wazoo_rows),
        '[' || (SELECT coalesce(group_concat(j), '') FROM wazoo_rows) || ']', '${TOO_LONG}')`,
      args,
    );
    if (text !== TOO_LONG) return resultOf(toRows(text, columns));
    return resultOf(await readPages(this, { rows, args, columns }));
  }

  /** Reads the whole result if it is small, else the first rows. */
  private async firstRows(sql: string, args: Argument[]) {
    const rows = async (limit: number, maxAnswer?: number) => {
      const some = `SELECT * FROM (${sql}) LIMIT ${limit}`;
      return (await this.all([{ sql: some, args }], maxAnswer))[0];
    };
    try {
      const result = await rows(SMALL + 1, MAX_SMALL);
      return { result, whole: result.results.length <= SMALL };
    } catch (error) {
      const tooMuch =
        error instanceof ConnectorFailure &&
        (error.code === "ANSWER_TOO_LARGE" || error.code === "CPU_LIMIT");
      if (!tooMuch) throw error;
      // A few rows of long texts.
      return { result: await rows(1), whole: false };
    }
  }

  /** text returns the rows as one text, by default up to the size of one text. */
  async text(
    sql: string,
    args: Argument[],
    options: CallOptions = {},
  ): Promise<string> {
    const guarded = guardText(this.client.storage, sql);
    const body = statementsBody([{ sql: guarded, args }], { text: true });
    const limits = { maxAnswer: ONE_TEXT.ascii, rows: true, ...options };
    return checkText(await this.send(body, limits));
  }
}
