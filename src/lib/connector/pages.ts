import { ConnectorFailure } from "./answer";
import type { Argument } from "./arguments";
import type { ResultReader } from "./read";
import type { Row } from "./results";
import { toRows } from "./row-text";
import { timedId } from "./signing";
import { runWrite } from "./write";

/** Pages are this many bytes, and longer by at most one row. */
const PAGE = 400_000;
/** One row has at most 2 MB, the limit of D1. */
const MAX_PAGE = 3_000_000;
const PAGES_AT_ONCE = 3;
/**
 * Most characters of a whole result. An isolate has 128 MB for all its requests,
 * and the count and the pages come from the user's account. The engine asks for
 * at most 1,000 rows at once, which are far smaller.
 */
const MAX_RESULT = 16_000_000;
const MAX_PAGES = MAX_RESULT / PAGE;
/** Most milliseconds for all pages. */
const MAX_TIME = 60_000;

/** Stores the rows as numbered pages, each a JSON list, in one statement. */
const storePages = (transfer: string, rows: string) =>
  `INSERT INTO wazoo_pieces (transfer, number, checksum, body) ${rows}
   SELECT '${transfer}', page, '', '[' || group_concat(j, ',' ORDER BY n) || ']'
   FROM (SELECT j, n, dense_rank() OVER (ORDER BY block) - 1 AS page
     FROM (SELECT j, n, CAST((sum(size) OVER (ORDER BY n) - size) / ${PAGE} AS INTEGER) AS block
       FROM (SELECT j, octet_length(j) AS size, row_number() OVER () AS n FROM wazoo_rows)))
   GROUP BY page`;

/**
 * readPages reads a result that is too long for one text. The pages are from one
 * moment, so others can write meanwhile.
 */
export async function readPages(
  reader: ResultReader,
  query: { rows: string; args: Argument[]; columns: string[] },
): Promise<Row[]> {
  const id = timedId();
  const { client } = reader;
  const sql = storePages(id, query.rows);
  const start = Date.now();
  await runWrite(client, [{ sql, args: query.args }]).catch((cause) => {
    // Only pages were written, so the read can be repeated.
    if (cause instanceof ConnectorFailure && cause.code === "UNKNOWN") {
      throw new ConnectorFailure("UNREACHABLE", undefined, { cause });
    }
    throw cause;
  });
  const [counted] = await reader.all([
    {
      sql: "SELECT count(*) AS n FROM wazoo_pieces WHERE transfer = ?",
      args: [id],
    },
  ]);
  const count = Number(counted.results[0]?.n);
  if (!(count > 0 && count <= MAX_PAGES)) {
    throw new ConnectorFailure("ANSWER_TOO_LARGE");
  }
  const pages: Row[][] = Array.from({ length: count });
  let next = 0;
  let size = 0;
  const readNext = async () => {
    while (next < count) {
      const page = next++;
      const text = await reader.text(
        "SELECT body FROM wazoo_pieces WHERE transfer = ? AND number = ?",
        [id, page],
        MAX_PAGE,
      );
      size += text.length;
      if (size > MAX_RESULT) throw new ConnectorFailure("ANSWER_TOO_LARGE");
      if (Date.now() - start > MAX_TIME) {
        throw new ConnectorFailure("UNREACHABLE");
      }
      pages[page] = toRows(text, query.columns);
    }
  };
  await Promise.all(Array.from({ length: PAGES_AT_ONCE }, readNext));
  const drop = "DELETE FROM wazoo_pieces WHERE transfer = ?";
  // The connector deletes them after an hour when this fails.
  await runWrite(client, [{ sql: drop, args: [id] }]).catch(() => {});
  return pages.flat();
}
