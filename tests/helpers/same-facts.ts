import { sha256Hex } from "@/lib/crypto";
import { db } from "./byok-cleanup-harness";

interface Row {
  s: string;
  s_type: string;
  p: string;
  o: string;
  o_type: string;
  o_datatype: string | null;
  o_lang: string | null;
  o_direction: string | null;
  g: string;
  g_type: string;
  derived: number | null;
}

const isBlank = (type: string) => type === "BlankNode";

/** A blank node inside a stored triple term, whose text is JSON. */
const INNER = /\["B","([^"]+)"\]/g;
const innerLabels = (row: Row) =>
  row.o_type === "Literal"
    ? []
    : Array.from(row.o.matchAll(INNER), ([, label]) => label!);

/** storedRows reads every fact a world holds, inferred ones included. */
export const storedRows = (worldId: string) =>
  db.raw
    .prepare("SELECT * FROM quads WHERE world_id = ?")
    .all(worldId) as unknown as Row[];

/**
 * factsOf returns a world's facts, one sorted string each, with every blank
 * node named after what it is linked to instead of its label. Two worlds that
 * differ only in labels give the same list. It throws when two nodes of a world
 * can't be told apart, because equal lists would then prove nothing.
 */
export async function factsOf(worldId: string): Promise<string[]> {
  const rows = storedRows(worldId);
  const labels = new Set<string>();
  for (const row of rows) {
    if (isBlank(row.s_type)) labels.add(row.s);
    if (isBlank(row.o_type)) labels.add(row.o);
    if (isBlank(row.g_type)) labels.add(row.g);
    for (const label of innerLabels(row)) labels.add(label);
  }
  let names = new Map([...labels].map((label) => [label, "node"]));
  const write = (row: Row, self?: string) => {
    const node = (label: string) =>
      label === self ? "_:self" : `_:${names.get(label)}`;
    const term = (value: string, type: string) => {
      if (isBlank(type)) return node(value);
      if (type === "Literal") return value;
      return value.replace(INNER, (_, label: string) => node(label));
    };
    return JSON.stringify([
      term(row.s, row.s_type),
      row.p,
      [term(row.o, row.o_type), row.o_type],
      [row.o_datatype, row.o_lang, row.o_direction],
      [term(row.g, row.g_type), row.g_type],
      row.derived ? "inferred" : "stated",
    ]);
  };
  const distinct = () => new Set(names.values()).size;
  for (let before = -1; distinct() > before;) {
    before = distinct();
    const next = new Map<string, string>();
    for (const label of labels) {
      const around = rows
        .filter(
          (row) =>
            (isBlank(row.s_type) && row.s === label) ||
            (isBlank(row.o_type) && row.o === label) ||
            (isBlank(row.g_type) && row.g === label) ||
            innerLabels(row).includes(label),
        )
        .map((row) => write(row, label))
        .sort();
      next.set(label, await sha256Hex(around.join("\n")));
    }
    names = next;
  }
  if (distinct() < labels.size) throw new Error("Blank nodes look the same");
  return rows.map((row) => write(row)).sort();
}
