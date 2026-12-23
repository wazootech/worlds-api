import { isLimit } from "./database-error";
import { ConnectorError, unknownResult } from "./errors";
import { prepareAll, resultsOf, sqlOf } from "./statements";
import { cleanUp, runBatch } from "./tables";
import { oldestId, REQUEST_LIFE } from "./timed-id";
import { type Transfer, transferOf } from "./transfers";

type Body = Record<string, unknown>;

/** databaseBytes also cleans up, because a quiet connection gets no writes. */
export async function databaseBytes(db: D1Database): Promise<number> {
  const results = await runBatch(db, cleanUp(db));
  return results[results.length - 1].meta.size_after;
}

/** read runs statements that don't write. */
export async function read(db: D1Database, body: Body): Promise<Response> {
  const statements = prepareAll(db, body.statements);
  if (body.text === true && statements.length !== 1) {
    throw new ConnectorError("INVALID_REQUEST", "Text is of one statement");
  }
  const results = await runBatch(db, statements, sqlOf(body.statements));
  if (body.text !== true) return Response.json({ results: resultsOf(results) });
  const [row] = results[0].results as Body[];
  if (!row) throw new ConnectorError("NOT_FOUND", "No row");
  const [text] = Object.values(row);
  if (typeof text !== "string") {
    throw new ConnectorError("INVALID_REQUEST", "The result is not text");
  }
  return new Response(text);
}

/** Whether the ID ?1 is too old, by the database's clock. */
const EXPIRED = `?1 < ${oldestId(REQUEST_LIFE)}`;
/** Whether all ?3 pieces of the transfer ?2 are there, if there is one. */
const COMPLETE = `(?2 IS NULL OR (?4 AND (SELECT count(*) = ?3 AND max(number) = ?3 - 1
  FROM wazoo_pieces WHERE transfer = ?2)))`;

/** withRequest prepares SQL with the parameters of EXPIRED and COMPLETE. */
function withRequest(
  db: D1Database,
  sql: string,
  id: string,
  transfer?: Transfer,
): D1PreparedStatement {
  const { id: transferId = null, pieces = 0, current = false } = transfer ?? {};
  return db.prepare(sql).bind(id, transferId, pieces, current ? 1 : 0);
}

/**
 * CLAIM is the first statement of a write. It stores the request ID, and fails
 * when the ID is there already or too old, or when a piece is missing. That
 * stops the whole batch.
 */
const CLAIM = `INSERT INTO wazoo_requests (id)
  SELECT CASE WHEN NOT ${EXPIRED} AND ${COMPLETE} THEN ?1 END`;

const EXPLAIN = `SELECT ${EXPIRED} AS expired, ${COMPLETE} AS complete,
  EXISTS (SELECT 1 FROM wazoo_requests WHERE id = ?1) AS applied`;

/**
 * reasonOf looks up why a write failed, because a statement of the caller could
 * imitate D1's message about CLAIM. It looks for the ID first: a repeated
 * commit must never hear that pieces are missing, because the caller would then
 * import everything again. When the look fails too, nobody knows whether the
 * write was done, whatever the first error said. That can be when a daily limit
 * is reached, so the answer names the limit.
 */
async function reasonOf(
  db: D1Database,
  explain: D1PreparedStatement,
  error: unknown,
): Promise<unknown> {
  const [{ results }] = await runBatch(db, [explain]).catch(() => {
    throw unknownResult(isLimit(error) ? error.code : undefined);
  });
  const [found] = results as Array<
    Record<"applied" | "expired" | "complete", number>
  >;
  if (found.applied) {
    return new ConnectorError("ALREADY_APPLIED", "This write was done before");
  }
  if (found.expired) {
    return new ConnectorError("REQUEST_EXPIRED", "The write waited too long", {
      now: Date.now(),
    });
  }
  if (!found.complete) {
    return new ConnectorError("TRANSFER_INCOMPLETE", "Pieces are missing");
  }
  return error;
}

/** write runs the statements all or none, and at most once per request ID. */
export async function write(
  db: D1Database,
  requestId: string,
  body: Body,
): Promise<Response> {
  const statements = prepareAll(db, body.statements);
  const transfer = transferOf(body.transfer);
  const used = db
    .prepare("DELETE FROM wazoo_pieces WHERE transfer = ?")
    .bind(transfer?.id ?? null);
  const results = await runBatch(
    db,
    [
      withRequest(db, CLAIM, requestId, transfer),
      ...statements,
      ...(transfer ? [used] : []),
      ...cleanUp(db),
    ],
    sqlOf(body.statements),
  ).catch(async (error: unknown) => {
    const explain = withRequest(db, EXPLAIN, requestId, transfer);
    throw await reasonOf(db, explain, error);
  });
  return Response.json({
    results: resultsOf(results.slice(1, 1 + statements.length)),
  });
}
