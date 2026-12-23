import { ConnectorError } from "./errors";
import { prepareAll, resultsOf } from "./statements";
import { cleanUp, runBatch } from "./tables";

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
  const results = await runBatch(db, statements);
  if (body.text !== true) return Response.json({ results: resultsOf(results) });
  const [row] = results[0].results as Body[];
  if (!row) throw new ConnectorError("NOT_FOUND", "No row");
  const [text] = Object.values(row);
  if (typeof text !== "string") {
    throw new ConnectorError("INVALID_REQUEST", "The result is not text");
  }
  return new Response(text);
}

/** write runs the statements all or none, and at most once per request ID. */
export async function write(
  db: D1Database,
  requestId: string,
  body: Body,
): Promise<Response> {
  const statements = prepareAll(db, body.statements);
  // Fails when the ID is there already, which stops the whole batch.
  const claim = db
    .prepare("INSERT INTO wazoo_requests (id) VALUES (?)")
    .bind(requestId);
  const results = await runBatch(db, [claim, ...statements, ...cleanUp(db)]);
  return Response.json({
    results: resultsOf(results.slice(1, 1 + statements.length)),
  });
}
