import { describe, expect, it } from "vitest";
import { buildSearchResultId } from "@wazootech/worlds-cloudflare";
import { modelKey } from "@wazootech/worlds-sdk";
import {
  modelVectorId,
  physicalVectorId,
  worldVectorIds,
} from "@/lib/embeddings/vectors";
import {
  legacyVectorId,
  listMigratableWorlds,
  migrateWorld,
} from "../scripts/vector-layout.mjs";

const WORLD = "w_00000000-0000-4000-8000-0000000000c1";
const MODEL = "openai/text-embedding-3-small";

type Stored = { values: number[]; metadata: Record<string, string> };
type Row = Record<string, string | number>;

/** chunk is a D1 chunk row whose fact is the given text. */
const chunk = (chunk_id: number, value: string): Row => ({
  chunk_id,
  subject: `urn:s${chunk_id}`,
  predicate: "urn:p",
  graph: "",
  value,
});

/** A Vectorize fake whose writes show up only after `settle`, as on Cloudflare. */
function fakeVectorize() {
  const store = new Map<string, Stored>();
  let pending: Array<[string, Stored]> = [];
  return {
    store,
    settle: () => {
      for (const [id, vector] of pending) store.set(id, vector);
      pending = [];
    },
    getByIds: async (ids: string[]) => {
      expect(ids.length).toBeLessThanOrEqual(20);
      return ids.flatMap((id) => {
        const vector = store.get(id);
        return vector ? [{ id, ...vector }] : [];
      });
    },
    upsert: async (vectors: Array<{ id: string } & Stored>) => {
      for (const { id, ...vector } of vectors) pending.push([id, vector]);
    },
    deleteByIds: async (ids: string[]) => {
      for (const id of ids) store.delete(id);
    },
  };
}

/** A D1 fake that pages chunk rows by chunk_id, as the migration asks. */
function fakeD1(rows: Row[], worlds: Row[] = []) {
  return async (sql: string, params: unknown[]) => {
    if (sql.includes("FROM worlds")) return worlds;
    const [, after] = params as [string, number];
    return rows.filter((row) => Number(row.chunk_id) > after).slice(0, 200);
  };
}

async function oldIdOf(row: Row) {
  const resultId = await buildSearchResultId({
    subject: String(row.subject),
    predicate: String(row.predicate),
    graph: String(row.graph),
    text: String(row.value),
  });
  return physicalVectorId(WORLD, resultId);
}

describe("vector layout migration", () => {
  it("computes the ids worlds-api and the SDK use", async () => {
    const resultId = "q2.example";
    const legacy = await physicalVectorId(WORLD, resultId);
    expect(await legacyVectorId(WORLD, resultId)).toBe(legacy);
    expect(await modelVectorId(WORLD, resultId, MODEL)).toBe(
      `${legacy}.${modelKey(MODEL)}`,
    );
    const ids = await worldVectorIds(WORLD, resultId);
    expect(ids[0]).toBe(legacy);
    expect(ids).toContain(`${legacy}.${modelKey(MODEL)}`);
    expect(ids.every((id) => id.length <= 64)).toBe(true);
  });

  it("lists only worlds whose vectors match their current model", async () => {
    const d1 = fakeD1(
      [],
      [
        { world_id: "a", embedding_model: MODEL, model: MODEL },
        { world_id: "b", embedding_model: MODEL, model: "other" },
      ],
    );
    expect(await listMigratableWorlds(d1)).toEqual({
      worlds: [{ worldId: "a", modelId: MODEL }],
      skipped: ["b"],
    });
  });

  it("counts, copies with a model tag, then deletes only copied vectors", async () => {
    // 250 rows span two D1 pages and many 20-id reads.
    const rows = Array.from({ length: 250 }, (_, i) => chunk(i + 1, `t${i}`));
    const vectorize = fakeVectorize();
    for (const row of rows.slice(0, 240)) {
      vectorize.store.set(await oldIdOf(row), {
        values: [1, 0],
        metadata: { world_id: WORLD, value: String(row.value) },
      });
    }
    const d1 = fakeD1(rows);
    const run = (mode: string) =>
      migrateWorld({ d1, vectorize, worldId: WORLD, modelId: MODEL, mode });
    const key = modelKey(MODEL);

    expect(await run("count")).toEqual({
      worldId: WORLD,
      chunks: 250,
      found: 240,
      copied: 0,
      deleted: 0,
    });
    expect((await run("copy")).copied).toBe(240);
    // Writes have not landed yet, so nothing old may go.
    expect((await run("delete-old")).deleted).toBe(0);
    vectorize.settle();
    const copy = vectorize.store.get(`${await oldIdOf(rows[0]!)}.${key}`);
    expect(copy).toEqual({
      values: [1, 0],
      metadata: { world_id: WORLD, value: "t0", model_key: key },
    });
    expect((await run("delete-old")).deleted).toBe(240);
    expect(vectorize.store.size).toBe(240);
    expect([...vectorize.store.keys()].every((id) => id.endsWith(key))).toBe(
      true,
    );
  });

  it("refuses an unknown mode", async () => {
    await expect(
      migrateWorld({
        d1: fakeD1([]),
        vectorize: fakeVectorize(),
        worldId: WORLD,
        modelId: MODEL,
        mode: "move",
      }),
    ).rejects.toThrow("unknown mode: move");
  });
});
