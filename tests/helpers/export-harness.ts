import type { Quad } from "@rdfjs/types";
import { expect } from "vitest";
import {
  clearSdkCache,
  getWorldSdk,
  resolveWorldDatabase,
} from "@/lib/world-db";
import { call, db, envOf, WORLD } from "./world-usage-harness";

/** Every format that export writes, in the order of EXPORT_FORMATS. */
export const FORMATS = [
  "application/json",
  "text/plain",
  "application/n-quads",
  "application/n-triples",
  "text/turtle",
  "application/trig",
  "application/ld+json",
];

export const WHOLE = `limit=${Number.MAX_SAFE_INTEGER}`;

export async function importData(
  data: string,
  contentType = "application/n-quads",
) {
  const body = { data, contentType };
  // Some tests store more than a world may by default.
  const env = envOf({ WORLD_STORAGE_LIMIT_BYTES: "1000000000" });
  const res = await call(`/worlds/${WORLD}/import`, "ns-key", body, env);
  expect(res.status).toBe(200);
}

/**
 * Stores quads with literal objects straight into the tables, which is much
 * faster than an import. The IDs sort in another order than the array.
 */
export async function storeQuads(
  quads: Array<{ s: string; p: string; o: string; g?: string }>,
) {
  await sdkQuads(); // creates the tables
  const insert = db.raw.prepare(`INSERT INTO quads
    (quad_id, s, s_type, p, o, o_type, o_datatype, g, g_type, world_id)
    VALUES (?, ?, ?, ?, ?, 'Literal', NULL, ?, ?, ?)`);
  const type = (term: string) =>
    term.startsWith("_:") ? "BlankNode" : "NamedNode";
  db.raw.exec("BEGIN");
  quads.forEach(({ s, p, o, g = "" }, i) => {
    const id = `q2.${String((i * 7919) % 1_000_003).padStart(7, "0")}`;
    const graph = [g.replace("_:", ""), g ? type(g) : "DefaultGraph"];
    insert.run(id, s.replace("_:", ""), type(s), p, o, ...graph, WORLD);
  });
  db.raw.exec("COMMIT");
}

export const exportWorld = (format: string, query = "", env = envOf()) =>
  call(
    `/worlds/${WORLD}/export?format=${encodeURIComponent(format)}&${query}`,
    "ns-key",
    undefined,
    env,
  );

/** The world's quads, read by the SDK in the order it keeps. */
export async function sdkQuads(): Promise<Quad[]> {
  const ref = await resolveWorldDatabase(envOf(), WORLD);
  const sdk = await getWorldSdk(envOf(), ref!);
  const exported = await sdk.export({ format: { kind: "quads" } });
  return exported.kind === "quads" ? exported.quads : [];
}

/** Follows X-Next-Offset from the start and returns each page's text. */
export async function pages(format: string, limit: number): Promise<string[]> {
  const texts: string[] = [];
  let offset: string | null = "0";
  while (offset !== null) {
    const res = await exportWorld(format, `limit=${limit}&offset=${offset}`);
    expect(res.status).toBe(200);
    texts.push(await res.text());
    const next = res.headers.get("X-Next-Offset");
    if (next !== null) expect(Number(next)).toBe(Number(offset) + limit);
    offset = next;
  }
  return texts;
}

/** The statements of a JSON-LD export, one string each. */
export function jsonLdStatements(text: string): string[] {
  const found: string[] = [];
  for (const graph of JSON.parse(text)["@graph"]) {
    for (const { "@id": subject, ...values } of graph["@graph"]) {
      for (const [predicate, objects] of Object.entries(values)) {
        for (const object of objects as unknown[]) {
          const id = graph["@id"] ?? "";
          found.push(JSON.stringify([id, subject, predicate, object]));
        }
      }
    }
  }
  return found.sort();
}

/**
 * A database that records how much text each query on the quads returned, and
 * that can fail from the nth such query on.
 */
export function watchedEnv(failFrom = Infinity) {
  clearSdkCache(); // a cached SDK holds the database that is not watched
  const reads: Array<{ rows: number; chars: number }> = [];
  const watch = (sql: string, statement: any): any => ({
    ...statement,
    bind: (...values: unknown[]) => watch(sql, statement.bind(...values)),
    async all() {
      if (!/^SELECT (?!COUNT).* FROM quads/s.test(sql)) return statement.all();
      if (reads.length + 1 >= failFrom) throw new Error("D1 went away");
      const result = await statement.all();
      const chars = JSON.stringify(result.results).length;
      reads.push({ rows: result.results.length, chars });
      return result;
    },
  });
  const DB = {
    ...db,
    prepare: (sql: string) => watch(sql, db.prepare(sql)),
  };
  return { env: envOf({ DB }), reads };
}
