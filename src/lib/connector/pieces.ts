import type { Argument, Statement } from "./arguments";
import { hex, timedId } from "./signing";

/**
 * PIECE_SIZE is the most that a piece costs, as costOf counts it: 125 KB of
 * English text. A full piece is the request that costs the connector the most
 * CPU, and Workers Free allows 10 ms.
 */
export const PIECE_SIZE = 125_000;

/** What one part of a character outside ASCII costs, compared to a letter. */
const NOT_ASCII = 6;
const costAt = (text: string, at: number) =>
  text.charCodeAt(at) < 128 ? 1 : NOT_ASCII;

/**
 * costOf is how much CPU a text costs the connector, in ASCII characters. Others
 * take two or three bytes, and each byte costs up to twice as much, as measured.
 */
export function costOf(text: string): number {
  let cost = 0;
  for (let at = 0; at < text.length; at++) cost += costAt(text, at);
  return cost;
}

/** PieceRange is where some data is, as arguments of FROM_PIECES. */
export type PieceRange = [transfer: string, first: number, last: number];

/** The rows of a PieceRange, in order: each `value` is an item of a JSON list. */
export const FROM_PIECES =
  "FROM wazoo_pieces CROSS JOIN json_each(body) WHERE transfer = ? AND number BETWEEN ? AND ?";

/** The whole text of a PieceRange, cut without regard to its content. */
export const TEXT_OF_PIECES =
  "(SELECT group_concat(body, '' ORDER BY number) FROM wazoo_pieces WHERE transfer = ? AND number BETWEEN ? AND ?)";

/** Pieces collects the large parts of one write, to be sent before it. */
export class Pieces {
  readonly transfer = timedId();
  readonly bodies: string[] = [];

  /** addItems stores a JSON list, whose items are JSON already. */
  addItems(items: Iterable<string>): PieceRange {
    const first = this.bodies.length;
    let list: string[] = [];
    let size = 0;
    const close = () => {
      if (list.length > 0) this.bodies.push(`[${list.join(",")}]`);
      list = [];
      size = 0;
    };
    for (const item of items) {
      const cost = costOf(item);
      if (size + cost > PIECE_SIZE) close();
      list.push(item);
      size += cost + 1;
    }
    close();
    return [this.transfer, first, this.bodies.length - 1];
  }

  /** addText stores a text of any length. */
  addText(text: string): PieceRange {
    const first = this.bodies.length;
    for (let at = 0; at < text.length;) {
      let end = at;
      for (let cost = 0; end < text.length; end++) {
        cost += costAt(text, end);
        if (cost > PIECE_SIZE) break;
      }
      // A character of two halves must not be cut.
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      this.bodies.push(text.slice(at, end));
      at = end;
    }
    return [this.transfer, first, this.bodies.length - 1];
  }
}

/** Arguments longer than this are sent as pieces. */
const LONG = 1_000;

const isLong = (arg: Argument) =>
  arg !== null && typeof arg !== "number" && arg.length > LONG;

/** Finds the parameters, and skips quoted text and names. */
const TOKENS = /'(?:[^']|'')*'|"(?:[^"]|"")*"|\?\d*/g;

/** withLongArguments moves the long arguments of one statement into pieces. */
export function withLongArguments(
  { sql, args }: Statement,
  pieces: Pieces,
): Statement {
  // Numbered parameters can appear twice, so they are left alone.
  const numbered = sql.match(TOKENS)?.some((token) => /^\?\d/.test(token));
  if (numbered || !args.some(isLong)) return { sql, args };
  const next = [...args];
  const newArgs: Argument[] = [];
  const newSql = sql.replace(TOKENS, (token) => {
    if (token !== "?") return token;
    const arg = next.shift() ?? null;
    if (!isLong(arg)) {
      newArgs.push(arg);
      return token;
    }
    const bytes = arg instanceof Uint8Array;
    newArgs.push(...pieces.addText(bytes ? hex(arg) : String(arg)));
    return bytes ? `unhex(${TEXT_OF_PIECES})` : TEXT_OF_PIECES;
  });
  return { sql: newSql, args: newArgs };
}
