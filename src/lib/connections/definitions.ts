import { D1SchemaBuilder } from "@wazootech/worlds-cloudflare/schema";
import { CHUNKS_BY_WORLD } from "@/lib/purge-data";

/** SchemaObject is a row of `sqlite_master`. */
export type SchemaObject = { name: string; sql: string | null };

/** IDENTITY_TABLE holds the ID of the connection that a database belongs to. */
export const IDENTITY_TABLE =
  "CREATE TABLE IF NOT EXISTS wazoo_connection (id TEXT NOT NULL PRIMARY KEY)";

/** The tables of the engine's own records and of the connector. */
const RECORDS = [
  "CREATE TABLE worlds_data_plane_schema (schema_version_id INTEGER PRIMARY KEY, version INTEGER NOT NULL UNIQUE, applied_at TEXT NOT NULL DEFAULT (datetime('now')))",
  "CREATE TABLE worlds_data_plane_setup (variant TEXT NOT NULL, version INTEGER NOT NULL, completed_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (variant, version))",
  "CREATE TABLE wazoo_pieces (transfer TEXT NOT NULL, number INTEGER NOT NULL, checksum TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (transfer, number)) WITHOUT ROWID",
  "CREATE TABLE wazoo_requests (id TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID",
];

/** SQLite makes these for `chunks_fts`, and D1 and SQLite reserve the others. */
const SYSTEM = /^(sqlite_.*|_cf_.*|chunks_fts_(data|idx|docsize|config))$/i;

/** Everything that our setup can create, for worlds with and without options. */
function ourDefinitions(): string[] {
  const builder = new D1SchemaBuilder(1536, {
    worldId: "w",
    provenance: true,
  });
  return [
    ...builder.buildTables(),
    ...builder.buildIndexes(),
    builder.buildD1ChunksQuadIdIndex(),
    builder.buildD1ChunksFtsTable(),
    ...builder.buildD1ChunksTriggers(),
    CHUNKS_BY_WORLD,
    IDENTITY_TABLE,
    ...RECORDS,
  ];
}

/** Writes SQL in one way: only quoted text keeps its spaces and letter case. */
function normalized(sql: string): string {
  const parts = sql.match(/'(?:[^']|'')*'|["`[]\w+["`\]]|[\w$]+|\S/g) ?? [];
  return parts
    .map((part) =>
      part.startsWith("'")
        ? part
        : part.replace(/^\W(\w+)\W$/, "$1").toLowerCase(),
    )
    .join(" ")
    .replace(/^(create (?:virtual )?\w+(?: index)?) if not exists /, "$1 ")
    .replace(/( ;)+$/, "")
    .replace(/f32_blob \( \d+ \)/, "f32_blob");
}

const nameOf = (sql: string) =>
  /^create (?:unique )?(?:virtual )?\w+ (\w+)/.exec(sql)?.[1] ?? "";

/** The columns and constraints of a table, and what stands around them. */
function partsOf(sql: string) {
  const table = /^(create table \w+) \( (.*) \)([^)]*)$/.exec(sql);
  if (!table) return undefined;
  const parts: string[] = [];
  let depth = 0;
  let part: string[] = [];
  for (const token of table[2].match(/'(?:[^']|'')*'|\S+/g) ?? []) {
    if (token === "(") depth++;
    if (token === ")") depth--;
    if (token === "," && depth === 0) {
      parts.push(part.join(" "));
      part = [];
    } else {
      part.push(token);
    }
  }
  return { around: table[1] + table[3], parts: [...parts, part.join(" ")] };
}

const isConstraint = (part: string) =>
  /^(primary|unique|check|foreign|constraint)\b/.test(part);

/**
 * Older versions of ours put columns in another order, left out a NOT NULL, or
 * lacked a column that setup adds. Any other difference could lose writes.
 */
function isSameTable(actual: string, ours: string): boolean {
  const [a, b] = [partsOf(actual), partsOf(ours)];
  if (!a || !b || a.around !== b.around) return false;
  const known = (part: string) =>
    b.parts.some(
      (own) => part === own || part === own.replace(" not null", ""),
    );
  return (
    a.parts.every(known) &&
    b.parts.filter(isConstraint).every((part) => a.parts.includes(part))
  );
}

/** foreignObjects names what is in a database and isn't ours, or was changed. */
export function foreignObjects(objects: readonly SchemaObject[]): string[] {
  const ours = new Map(
    ourDefinitions()
      .map(normalized)
      .map((sql) => [nameOf(sql), sql]),
  );
  return objects
    .filter(({ name, sql }) => {
      if (SYSTEM.test(name)) return false;
      const own = ours.get(name.toLowerCase());
      const actual = normalized(sql ?? "");
      return !own || (actual !== own && !isSameTable(actual, own));
    })
    .map(({ name }) => name);
}
