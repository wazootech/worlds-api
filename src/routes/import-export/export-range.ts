/** Quads of one world, in the order of their IDs. */
export interface QuadRange {
  worldId: string;
  /** Only quads whose ID follows this one. */
  after?: string;
  /** Only quads up to this ID, which is included. */
  through?: string;
  predicate?: string;
  /**
   * Leave out a quad when its subject has the same text under this predicate, in
   * any graph and language.
   */
  unlessUnder?: string;
  /** Narrow bounded reads to the terms needed for an MCP preview. */
  terms?: { column: "s" | "g" | "o"; values: string[] };
  graphs?: "default" | "named";
  /** Leave out the facts that the world inferred. */
  statedOnly?: boolean;
}

/**
 * conditions selects a range. The `+` keeps SQLite on the primary key
 * (world_id, quad_id): an index on the predicate or the graph would read other
 * worlds' rows too, and sort them.
 */
export function conditions(range: QuadRange): {
  where: string;
  args: unknown[];
} {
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
  if (range.unlessUnder !== undefined) {
    // Found by subject and text. The `+` keeps the look off the world's key.
    where.push(`NOT EXISTS (SELECT 1 FROM quads AS twin
      WHERE twin.s = quads.s AND twin.p = ? AND twin.o = quads.o
        AND twin.s_type = quads.s_type AND twin.o_type = quads.o_type
        AND +twin.world_id = quads.world_id${
          range.statedOnly ? " AND twin.derived IS NOT 1" : ""
        })`);
    args.push(range.unlessUnder);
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
