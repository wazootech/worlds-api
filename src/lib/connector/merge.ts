import type { Argument, Statement } from "./arguments";
import { FROM_PIECES, type Pieces, withLongArguments } from "./pieces";
import { hex } from "./signing";

/** MergedStatement stands for `count` statements that followed each other. */
export interface MergedStatement extends Statement {
  count: number;
}

/** The engine's insert of one row, whose values are all arguments. */
const INSERT =
  /^\s*(INSERT (?:OR \w+ )?INTO \w+ \([^()]*\))\s+VALUES\s+\(\?(?:, ?\?)*\)\s*$/;
/** The engine's delete by a list of IDs. The last argument is the world. */
const DELETE =
  /^\s*(DELETE FROM \w+ WHERE (?:\w+ = \d+ AND )?\w+ IN) \(\?(?:, ?\?)*\) AND world_id = \?\s*$/;

/** A row longer than this is sent on its own, with its values as pieces. */
const LONG_ROW = 200_000;

const isBytes = (arg: Argument) => arg instanceof Uint8Array;

/** Whether a column has only bytes, or only text and numbers, in both rows. */
const sameKinds = (a: Argument[], b: Argument[]) =>
  a.length === b.length &&
  a.every(
    (arg, i) => arg === null || b[i] === null || isBytes(arg) === isBytes(b[i]),
  );

const rowJson = (row: Argument[]) =>
  JSON.stringify(
    row.map((arg) => (arg instanceof Uint8Array ? hex(arg) : arg)),
  );

/** Takes the rows from `at` on that one INSERT can store. */
function insertRun(statements: readonly Statement[], at: number) {
  const { sql } = statements[at];
  const rows: string[] = [];
  const bytes = statements[at].args.map(isBytes);
  let kinds = statements[at].args;
  for (const statement of statements.slice(at)) {
    if (statement.sql !== sql || !sameKinds(kinds, statement.args)) break;
    const json = rowJson(statement.args);
    if (json.length > LONG_ROW) break;
    rows.push(json);
    kinds = kinds.map((kind, i) => kind ?? statement.args[i]);
    statement.args.forEach((arg, i) => (bytes[i] ||= isBytes(arg)));
  }
  const values = bytes.map((is, i) =>
    is ? `unhex(value->>${i})` : `value->>${i}`,
  );
  return { rows, values };
}

function mergeInserts(
  statements: readonly Statement[],
  at: number,
  pieces: Pieces,
): MergedStatement | undefined {
  const insert = INSERT.exec(statements[at].sql)?.[1];
  if (!insert) return undefined;
  const { rows, values } = insertRun(statements, at);
  if (rows.length === 0) return undefined;
  return {
    sql: `${insert} SELECT ${values.join(", ")} ${FROM_PIECES}`,
    args: pieces.addItems(rows),
    count: rows.length,
  };
}

/** Deleting two lists of IDs, one after the other, is deleting both. */
function mergeDeletes(
  statements: readonly Statement[],
  at: number,
  pieces: Pieces,
): MergedStatement | undefined {
  const start = DELETE.exec(statements[at].sql)?.[1];
  if (!start) return undefined;
  const world = statements[at].args.at(-1) ?? null;
  const ids: string[] = [];
  let count = 0;
  for (const { sql, args } of statements.slice(at)) {
    if (DELETE.exec(sql)?.[1] !== start || args.at(-1) !== world) break;
    if (args.some(isBytes)) break;
    ids.push(...args.slice(0, -1).map((id) => JSON.stringify(id)));
    count++;
  }
  if (count === 0) return undefined;
  return {
    // The key of `quads` starts with the world, so both parts must be usable.
    sql: `${start} (SELECT value ${FROM_PIECES}) AND world_id = ?`,
    args: [...pieces.addItems(ids), world],
    count,
  };
}

/**
 * mergeStatements makes few statements of many, which do the same in the same
 * order. What they store goes to `pieces`, so that the connector never has to
 * parse it.
 */
export function mergeStatements(
  statements: readonly Statement[],
  pieces: Pieces,
): MergedStatement[] {
  const merged: MergedStatement[] = [];
  for (let at = 0; at < statements.length; at += merged.at(-1)!.count) {
    merged.push(
      mergeInserts(statements, at, pieces) ??
        mergeDeletes(statements, at, pieces) ?? {
          ...withLongArguments(statements[at], pieces),
          count: 1,
        },
    );
  }
  return merged;
}
