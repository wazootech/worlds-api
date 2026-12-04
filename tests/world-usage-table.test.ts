import { beforeEach, describe, expect, it } from "vitest";
import app from "@/app";
import {
  assertControlPlaneSchema,
  CONTROL_PLANE_DDL,
  ensureControlPlaneSchema,
} from "@/lib/d1-schema";
import { runPurgeSweep } from "@/lib/purge";
import { createSqliteD1, type SqliteD1 } from "./helpers/sqlite-d1";

let db: SqliteD1;
const envOf = (database: SqliteD1) =>
  ({
    DB: database,
    WORLDS_API_ADMIN_KEY: "admin-token",
    RATE_LIMIT_RPM: "0",
  }) as any;

beforeEach(async () => {
  db = createSqliteD1();
  await ensureControlPlaneSchema(db as any);
});

function addWorld(worldId: string, namespace: string, state = "active") {
  db.raw
    .prepare(
      "INSERT INTO worlds (world_id, namespace, display_name, state) VALUES (?, ?, '', ?)",
    )
    .run(worldId, namespace, state);
  db.raw
    .prepare(
      "INSERT INTO world_usage (world_id, day, requests, update_time) VALUES (?, '2026-12-03', 7, ''), (?, '2026-12-04', 1, '')",
    )
    .run(worldId, worldId);
}

const worldsWithUsage = () =>
  (
    db.raw
      .prepare("SELECT DISTINCT world_id FROM world_usage ORDER BY world_id")
      .all() as Array<{ world_id: string }>
  ).map((row) => row.world_id);

describe("the world_usage table", () => {
  const isUsage = (ddl: string) => ddl.includes("world_usage");

  it("is added to a database that has the schema from before it", async () => {
    const old = createSqliteD1();
    for (const ddl of CONTROL_PLANE_DDL) {
      if (!isUsage(ddl)) await old.prepare(ddl).run();
    }
    old.raw.exec(
      "INSERT INTO worlds (world_id, namespace, display_name) VALUES ('w_1', 'ns', 'kept')",
    );
    // The first run adds the table; every isolate after it runs the DDL again.
    await ensureControlPlaneSchema(old as any);
    old.raw.exec(
      "INSERT INTO world_usage (world_id, day, update_time) VALUES ('w_1', '2026-12-04', '')",
    );
    await ensureControlPlaneSchema(old as any);

    expect(old.raw.prepare("SELECT * FROM world_usage").all()).toMatchObject([
      { requests: 0, sparql_runs: 0, quads_imported: 0, quads_exported: 0 },
    ]);
    expect(
      old.raw.prepare("SELECT display_name FROM worlds").all(),
    ).toMatchObject([{ display_name: "kept" }]);
  });

  it("is not needed for /ready", async () => {
    db.raw.exec("DROP TABLE world_usage");
    await expect(assertControlPlaneSchema(db as any)).resolves.toBeUndefined();
  });
});

describe("deleting usage", () => {
  it("goes with a purged world, and only that one", async () => {
    addWorld("w_gone", "ns", "deleted");
    addWorld("w_grace", "ns", "deleted");
    addWorld("w_kept", "ns");
    db.raw.exec(
      "UPDATE worlds SET expire_time = '2000-01-01T00:00:00.000Z' WHERE world_id = 'w_gone'",
    );
    db.raw.exec(
      "UPDATE worlds SET expire_time = '2999-01-01T00:00:00.000Z' WHERE world_id = 'w_grace'",
    );
    expect(await runPurgeSweep(envOf(db))).toEqual({ purged: 1, failed: 0 });
    expect(worldsWithUsage()).toEqual(["w_grace", "w_kept"]);
  });

  it("goes with the namespace, worlds deleted earlier included", async () => {
    addWorld("w_active", "leaving");
    addWorld("w_deleted", "leaving", "deleted");
    addWorld("w_other", "staying");
    const res = await app.request(
      "/admin/namespaces/leaving/delete",
      { method: "POST", headers: { Authorization: "Bearer admin-token" } },
      envOf(db),
    );
    expect(res.status).toBe(200);
    expect(worldsWithUsage()).toEqual(["w_other"]);
  });
});
