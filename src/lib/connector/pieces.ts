import type { Argument, Statement } from "./arguments";
import { hex, timedId } from "./signing";

/**
 * PIECE_BYTES is the size of a piece of ASCII text. A full piece is the request
 * that costs the connector the most CPU, and Workers Free allows 10 ms.
 */
const PIECE_BYTES = 125_000;

const encoder = new TextEncoder();
/** TextSize is the length of a text in characters, and in UTF-8. */
type TextSize = { length: number; bytes: number };
const sizeOf = (text: string): TextSize => ({
  length: text.length,
  bytes: encoder.encode(text).length,
});

/**
 * fits tells whether a text costs the connector no more CPU than `most` bytes of
 * ASCII. One other character is enough to make each byte cost up to twice as
 * much, as measured, because the text is then kept and converted in another way.
 */
const fits = ({ length, bytes }: TextSize, most: number) =>
  bytes <= (bytes === length ? most : most / 2);

/** textFits is `fits` for a text, by default for one piece. */
export const textFits = (text: string, most = PIECE_BYTES) =>
  text.length <= most && fits(sizeOf(text), most);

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
    // With the brackets. Each item also has a comma, or one of them.
    let size: TextSize = { length: 1, bytes: 1 };
    const close = () => {
      if (list.length > 0) this.bodies.push(`[${list.join(",")}]`);
      list = [];
      size = { length: 1, bytes: 1 };
    };
    for (const item of items) {
      const { length, bytes } = sizeOf(item);
      const next = () => ({
        length: size.length + length + 1,
        bytes: size.bytes + bytes + 1,
      });
      if (!fits(next(), PIECE_BYTES)) close();
      list.push(item);
      size = next();
    }
    close();
    return [this.transfer, first, this.bodies.length - 1];
  }

  /** addText stores a text of any length. */
  addText(text: string): PieceRange {
    const first = this.bodies.length;
    const half = new Uint8Array(PIECE_BYTES / 2);
    for (let at = 0; at < text.length;) {
      let body = text.slice(at, at + PIECE_BYTES);
      // This never cuts a character of two halves.
      if (!textFits(body)) {
        body = body.slice(0, encoder.encodeInto(body, half).read);
      }
      this.bodies.push(body);
      at += body.length;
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
