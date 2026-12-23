import type { Quad } from "@rdfjs/types";
import {
  quadFromRow,
  type QuadRowReader,
} from "@wazootech/worlds-sdk/quad-store";
import { query, queryOne } from "@/lib/db";
import { withDirection } from "./row-direction";

type D1Database = import("@cloudflare/workers-types").D1Database;

/** The most quads one read returns. */
export const READ_ROWS = 5000;

/**
 * The most bytes of text one read returns. A single quad may be longer, up to
 * D1's limit of 2 MB for a row.
 */
export const READ_BYTES = 1_000_000;

const QUAD_COLUMNS = `s, s_type AS sType, p, o, o_type AS oType,
  o_datatype AS oDatatype, o_lang AS oLang, o_direction AS oDirection, g,
  g_type AS gType`;

/** Quads of one world, in the order of their IDs. */
export interface QuadRange {
  worldId: string;
  /** Only quads whose ID follows this one. */
  after?: string;
  /** Only quads up to this ID, which is included. */
  through?: string;
  predicate?: string;
  /** Narrow bounded reads to the terms needed for an MCP preview. */
  terms?: { column: "s" | "g" | "o"; values: string[] };
  graphs?: "default" | "named";
  /** Leave out the facts that the world inferred. */
  statedOnly?: boolean;
}

export interface QuadRead {
  quads: Quad[];
  /** How many places of the range were read. */
  size: number;
  /** The ID of the last quad read, to continue after. */
  last?: string;
  /** Whether the range holds quads after the last one. */
  more: boolean;
}

/**
 * readQuads reads the next quads of a range: up to `rows`, or fewer when their
 * text is long. It takes the IDs and lengths first, and then the text of the
 * quads that fit. An ID is a hash of its quad, so a write in between can remove
 * a quad but not make one longer.
 */
export async function readQuads(
  db: D1Database,
  range: QuadRange,
  { rows = READ_ROWS, offset = 0 }: { rows?: number; offset?: number } = {},
): Promise<QuadRead> {
  const wanted = Math.min(rows, READ_ROWS);
  const { where, args } = conditions(range);
  const measured = await query<{ id: string; bytes: number }>(
    db,
    `SELECT quad_id AS id, octet_length(s) + octet_length(p) + octet_length(o)
       + octet_length(g) + ifnull(octet_length(o_datatype), 0)
       + ifnull(octet_length(o_lang), 0) AS bytes
     FROM quads WHERE ${where} ORDER BY quad_id LIMIT ? OFFSET ?`,
    // One more than wanted tells whether the range goes on.
    [...args, wanted + 1, Math.min(offset, Number.MAX_SAFE_INTEGER)],
  );
  const ids = idsThatFit(measured, wanted);
  if (ids.length === 0) return { quads: [], size: 0, more: false };
  const found = await query<QuadRowReader & { oDirection?: string | null }>(
    db,
    `SELECT ${QUAD_COLUMNS} FROM quads
     WHERE world_id = ? AND quad_id IN (SELECT value FROM json_each(?))
     ORDER BY quad_id`,
    [range.worldId, JSON.stringify(ids)],
  );
  return {
    quads: found.map((row) => withDirection(quadFromRow(row), row.oDirection)),
    size: ids.length,
    last: ids.at(-1),
    more: measured.length > ids.length,
  };
}

/** idsThatFit takes the quads that READ_BYTES holds, and always the first. */
function idsThatFit(
  measured: Array<{ id: string; bytes: number }>,
  wanted: number,
): string[] {
  const ids: string[] = [];
  let bytes = 0;
  for (const quad of measured.slice(0, wanted)) {
    bytes += quad.bytes;
    if (bytes > READ_BYTES && ids.length > 0) break;
    ids.push(quad.id);
  }
  return ids;
}

/**
 * findRangeEnd returns the ID of the last of the next `rows` quads, and whether
 * the range goes on after it. It returns undefined when the range ends before.
 */
export async function findRangeEnd(
  db: D1Database,
  range: QuadRange,
  rows: number,
): Promise<{ through: string; more: boolean } | undefined> {
  const { where, args } = conditions(range);
  const ids = await query<{ id: string }>(
    db,
    `SELECT quad_id AS id FROM quads WHERE ${where} ORDER BY quad_id LIMIT 2 OFFSET ?`,
    [...args, rows - 1],
  );
  return ids[0] && { through: ids[0].id, more: ids.length > 1 };
}

/** findNamedGraphQuad returns the first quad of a range that is in a named graph. */
export async function findNamedGraphQuad(
  db: D1Database,
  range: QuadRange,
): Promise<Quad | undefined> {
  const { where, args } = conditions({ ...range, graphs: "named" });
  const row = await queryOne<QuadRowReader>(
    db,
    `SELECT ${QUAD_COLUMNS} FROM quads WHERE ${where} ORDER BY quad_id LIMIT 1`,
    args,
  );
  return row ? quadFromRow(row) : undefined;
}

/**
 * conditions selects a range. The `+` keeps SQLite on the primary key
 * (world_id, quad_id): an index on the predicate or the graph would read other
 * worlds' rows too, and sort them.
 */
function conditions(range: QuadRange): { where: string; args: unknown[] } {
  const where = ["world_id = ?"];
  const args: unknown[] = [range.worldId];
  if (range.after !== undefined) {
    where.push("quad_id > ?");
    args.push(range.after);
  }
  if (range.through !== undefined) {
    where.push("quad_id <= ?");
    args.push(range.through);
  }
  if (range.predicate !== undefined) {
    where.push("+p = ?");
    args.push(range.predicate);
  }
  if (range.terms) {
    const { column, values } = range.terms;
    where.push(`+${column} IN (SELECT value FROM json_each(?))`);
    args.push(JSON.stringify(values));
  }
  if (range.graphs) {
    where.push(
      `+g_type ${range.graphs === "default" ? "=" : "<>"} 'DefaultGraph'`,
    );
  }
  if (range.statedOnly) where.push("+derived IS NOT 1");
  return { where: where.join(" AND "), args };
}
