import { ConnectorError, unknownResult } from "./errors";
import { prepareAll, resultsOf, sqlOf } from "./statements";
import { cleanUp, runBatch } from "./tables";
import { oldestId, REQUEST_LIFE } from "./timed-id";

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

/**
 * claim is the first statement of a write. It stores the request ID, and fails
 * when the ID is there already or too old, which stops the whole batch.
 */
function claim(db: D1Database, requestId: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO wazoo_requests (id)
       SELECT CASE WHEN ?1 >= ${oldestId(REQUEST_LIFE)} THEN ?1 END`,
    )
    .bind(requestId);
}

/**
 * explain looks up why a write failed, because a statement of the caller could
 * imitate D1's message about `claim`. When the look fails too, nobody knows
 * whether the write was done, whatever the first error said.
 */
async function explain(
  db: D1Database,
  requestId: string,
  error: unknown,
): Promise<unknown> {
  const [{ results }] = await runBatch(db, [
    db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM wazoo_requests WHERE id = ?1) AS applied,
           ?1 < ${oldestId(REQUEST_LIFE)} AS expired`,
      )
      .bind(requestId),
  ]).catch(() => {
    throw unknownResult();
  });
  const [found] = results as Array<{ applied: number; expired: number }>;
  if (found.applied) {
    return new ConnectorError("ALREADY_APPLIED", "This write was done before");
  }
  if (found.expired) {
    return new ConnectorError("REQUEST_EXPIRED", "The write waited too long", {
      now: Date.now(),
    });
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
  const results = await runBatch(
    db,
    [claim(db, requestId), ...statements, ...cleanUp(db)],
    sqlOf(body.statements),
  ).catch(async (error: unknown) => {
    throw await explain(db, requestId, error);
  });
  return Response.json({
    results: resultsOf(results.slice(1, 1 + statements.length)),
  });
}
