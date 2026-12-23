import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import type { Env } from "@/env";
import {
  assertControlPlaneSchema,
  CONTROL_PLANE_DDL,
  ensureControlPlaneSchema,
} from "@/lib/d1-schema";
import { resolveWorldDatabase } from "@/lib/world-db";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** A real local D1. */
let DB: Env["DB"];
let dispose: () => Promise<void>;

beforeAll(async () => {
  const proxy = await getPlatformProxy<{ DB: Env["DB"] }>({
    configPath: "wrangler.local.toml",
    persist: false,
    remoteBindings: false,
  });
  ({ DB } = proxy.env);
  dispose = proxy.dispose;
});
afterAll(() => dispose());

/** The schema and the INSERT of the release before worlds-api#333. */
const before = CONTROL_PLANE_DDL.filter(
  (ddl) => !ddl.includes("connected_databases"),
).map((ddl) =>
  // From the comment above database_id to the end of the table.
  ddl.replace(/,\s*--[^\n]*\n\s*--[^\n]*\n\s*database_id TEXT[^)]*/, ""),
);
const addWorld = (id: string) =>
  DB.prepare(
    `INSERT INTO worlds (world_id, namespace, display_name, state, embedding_model, chunk_size, top_k, min_score, create_time, update_time)
     VALUES (?, 'ns', '', 'active', 'm', 1, 1, 0, '', '') RETURNING *`,
  )
    .bind(id)
    .first();

it("adds the columns to a live database, which the release before still uses", async () => {
  expect(before[0]).not.toMatch(/(database|storage)_id/);
  for (const ddl of before) await DB.prepare(ddl).run();
  await addWorld("w_old");

  await Promise.all([1, 2, 3].map(() => ensureControlPlaneSchema(DB)));
  await assertControlPlaneSchema(DB);

  // A rollback: the old code sets up and writes again.
  for (const ddl of before) await DB.prepare(ddl).run();
  await addWorld("w_rolled_back");

  await ensureControlPlaneSchema(DB);
  for (const id of ["w_old", "w_rolled_back"]) {
    const ref = await resolveWorldDatabase({ DB } as Env, id);
    expect(ref).toMatchObject({ worldId: id, namespace: "ns" });
    expect(ref).not.toHaveProperty("database");
  }
});
