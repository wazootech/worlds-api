import type { z } from "@hono/zod-openapi";
import { buildSearchResultId } from "@wazootech/worlds-sqlite/sql-core";
import type { Env } from "@/env";
import { factStore, type WorldPlace } from "@/lib/fact-store";
import type { SearchRequestSchema } from "@/lib/schemas";

type SearchBody = z.infer<typeof SearchRequestSchema>;

const FILTER_COLUMNS = { subjects: "s", predicates: "p", graphs: "g" } as const;

/**
 * Finds quads with LIKE when the search engine fails. The request's filter
 * applies here as it does in the engine: an empty list does not filter.
 */
export async function fallbackSearch(
  env: Env,
  world: WorldPlace,
  body: SearchBody,
) {
  const filter = filterConditions(body.filter);
  const pattern = `%${body.query}%`;
  // The parentheses keep the world and the filter applied to all three LIKE
  // clauses. Without them, quads from other worlds leak (worlds-api#74).
  const conditions = [
    "(s LIKE ? OR p LIKE ? OR o LIKE ?) AND world_id = ?",
    ...filter.conditions,
  ];
  const { results } = await factStore(env, world)
    .db.prepare(
      `SELECT s, p, o, g FROM quads WHERE ${conditions.join(" AND ")} ORDER BY s LIMIT ?`,
    )
    .bind(pattern, pattern, pattern, world.worldId, ...filter.args, body.limit)
    .all<{ s: string; p: string; o: string; g: string }>();

  return Promise.all(
    results.map(async (r) => ({
      id: await buildSearchResultId({
        subject: r.s,
        predicate: r.p,
        graph: r.g,
        text: r.o,
      }),
      subject: r.s,
      predicate: r.p,
      graph: r.g,
      content: r.o,
      score: null,
      scoreType: "unranked" as const,
    })),
  );
}

/** Each list is one JSON parameter, because D1 allows 100 parameters per query. */
function filterConditions(filter: SearchBody["filter"]) {
  const conditions: string[] = [];
  const args: string[] = [];
  for (const [side, operator] of [
    ["include", "IN"],
    ["exclude", "NOT IN"],
  ] as const) {
    for (const field of ["subjects", "predicates", "graphs"] as const) {
      const values = filter?.[side]?.[field];
      if (!values?.length) continue;
      conditions.push(
        `${FILTER_COLUMNS[field]} ${operator} (SELECT value FROM json_each(?))`,
      );
      args.push(JSON.stringify(values));
    }
  }
  return { conditions, args };
}

/** Logs why the engine failed, without any word that the request sent. */
export function logSearchFailure(
  worldId: string,
  body: SearchBody,
  error: unknown,
) {
  const { include, exclude } = body.filter ?? {};
  const sent = [include, exclude]
    .flatMap((lists) => Object.values(lists ?? {}).flat())
    .concat(body.query)
    .join("\n")
    .toLowerCase();
  const message = error instanceof Error ? error.message : String(error);
  console.warn("search engine failed; using the fallback query", {
    worldId,
    error: error instanceof Error ? error.name : typeof error,
    reason: message.replace(/[\p{L}\p{N}_]+/gu, (word) =>
      sent.includes(word.toLowerCase()) ? "[redacted]" : word,
    ),
  });
}
