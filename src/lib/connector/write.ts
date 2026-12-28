import { ConnectorFailure } from "./answer";
import { type Statement, statementsBody } from "./arguments";
import type { ConnectorClient } from "./client";
import { guardError, guardWrite } from "./guard";
import { mergeStatements } from "./merge";
import { Pieces, textFits } from "./pieces";
import { type Result, resultOf, resultsOf } from "./results";

/**
 * A batch within these is sent as it is, and larger ones in pieces. Bytes cost
 * the connector much more CPU than text, but not in a piece, which it doesn't
 * parse. `bytes` are counted before encoding: two vectors of 1,536 numbers.
 * The whole body has at most `text` bytes, or half of it when not all is ASCII.
 */
const DIRECT = { statements: 50, text: 100_000, bytes: 15_000 };
/** The connector refuses a body over 1,000,000 bytes. */
const MAX_BODY = 1_000_000;
const PIECES_AT_ONCE = 6;

/** A piece changes no facts, so a failed one never leaves a write in doubt. */
function pieceFailed(cause: unknown): never {
  if (!(cause instanceof ConnectorFailure) || cause.code !== "UNKNOWN") {
    throw cause;
  }
  const { limit } = cause;
  throw new ConnectorFailure("UNREACHABLE", undefined, { cause, limit });
}

/**
 * sendPieces sends all pieces. Each can be repeated, and arrive in any order.
 * They don't check whose database it is: only the write that follows uses them,
 * and it does check. In another database, they are deleted after an hour.
 */
async function sendPieces(client: ConnectorClient, pieces: Pieces) {
  const { transfer, bodies } = pieces;
  let next = 0;
  const failed = (error: unknown) => {
    // Without this piece, the others are of no use.
    next = bodies.length;
    return pieceFailed(error);
  };
  const sendNext = async () => {
    while (next < bodies.length) {
      const number = next++;
      const path = `/v1/transfers/${transfer}/${number}`;
      await client.call("PUT", path, bodies[number]).catch(failed);
    }
  };
  await Promise.all(Array.from({ length: PIECES_AT_ONCE }, sendNext));
}

/** Null when it had worked before, but its answer was lost. */
async function commit(
  client: ConnectorClient,
  body: string,
  count: number,
): Promise<Result[] | null> {
  let text: string;
  try {
    text = await client.call("POST", "/v1/write", body);
  } catch (error) {
    if (error instanceof ConnectorFailure && error.code === "ALREADY_APPLIED") {
      return null;
    }
    throw guardError(error);
  }
  try {
    // The first one is of the guard.
    return resultsOf(text, count + 1).slice(1);
  } catch (cause) {
    throw new ConnectorFailure("UNKNOWN", undefined, { cause });
  }
}

const bytesIn = (statements: readonly Statement[]) =>
  statements
    .flatMap(({ args }) => args)
    .reduce<number>(
      (sum, arg) => sum + (arg instanceof Uint8Array ? arg.length : 0),
      0,
    );

/**
 * runWrite runs statements all or none, and at most once, whatever their size.
 * Statements that were merged report their changes together, on the first one.
 * It returns null when they ran, but nobody can tell any more what they changed.
 */
export async function runWrite(
  client: ConnectorClient,
  statements: readonly Statement[],
): Promise<Result[] | null> {
  const guard = guardWrite(client.storage);
  const direct = statementsBody([guard, ...statements]);
  if (
    statements.length <= DIRECT.statements &&
    bytesIn(statements) <= DIRECT.bytes &&
    textFits(direct, DIRECT.text)
  ) {
    return commit(client, direct, statements.length);
  }
  const pieces = new Pieces();
  const merged = mergeStatements(statements, pieces);
  const { transfer: id, bodies } = pieces;
  const body = statementsBody(
    [guard, ...merged],
    bodies.length > 0 ? { transfer: { id, pieces: bodies.length } } : {},
  );
  // Checked before anything is sent, so that nothing is left behind.
  if (new TextEncoder().encode(body).length > MAX_BODY) {
    throw new Error("The batch has too many different statements");
  }
  await sendPieces(client, pieces);
  const results = await commit(client, body, merged.length);
  return (
    results &&
    merged.flatMap(({ count }, i) => [
      results[i],
      ...Array.from({ length: count - 1 }, () => resultOf([])),
    ])
  );
}
