import { beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "@/lib/crypto";
import { writeProvenance } from "@/lib/provenance";
import {
  addApiKey,
  addWorld,
  db,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";
import { readJson, type ErrorBody } from "./helpers/json";

// Runs the real @wazootech/worlds-cloudflare engine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

type Row = Record<string, string | undefined>;
const CAR = "urn:car";
const COLOR = "urn:color";

const call = (token: string, path: string, body: unknown, method = "POST") =>
  http(makeEnv(), token, `/worlds/${path}`, {
    method,
    body: JSON.stringify(body),
  });
const setProvenance = (worldId: string, provenance: boolean) =>
  call("w-token", worldId, { provenance }, "PATCH");
const importColor = (color: string, extra = {}, token = "w-token") =>
  call(token, `${WORLD_A}/import`, {
    data: `<${CAR}> <${COLOR}> "${color}" .`,
    ...extra,
  });
const recolor = (color: string, token = "w-token", headers = {}) =>
  http(makeEnv(), token, `/worlds/${WORLD_A}/sparql`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      query: `DELETE { <${CAR}> <${COLOR}> ?o } INSERT { <${CAR}> <${COLOR}> "${color}" } WHERE { <${CAR}> <${COLOR}> ?o }`,
    }),
  });

/** Headers a caller might send to claim another writer. */
const CLAIMED_WRITER_HEADERS = {
  "x-wazoo-writer": "someone-else",
  "x-writer": "someone-else",
  "x-forwarded-user": "someone-else",
  "x-on-behalf-of": "someone-else",
};

async function read(body: object = {}, token = "w-token", worldId = WORLD_A) {
  const res = await call(token, `${worldId}/provenance`, {
    subject: CAR,
    ...body,
  });
  expect(res.status).toBe(200);
  return (await readJson<{ records: Row[] }>(res)).records;
}

async function keyNamed(token: string, name: string, namespace = "ns-1") {
  await addApiKey(token, namespace, ["data:read", "data:write"]);
  const row = db.raw
    .prepare("SELECT uid FROM api_keys ORDER BY rowid DESC LIMIT 1")
    .get() as { uid: string };
  db.raw
    .prepare("UPDATE api_keys SET name = ? WHERE uid = ?")
    .run(name, row.uid);
  return row.uid;
}

beforeEach(() => {
  db.raw.exec("DROP TABLE IF EXISTS provenance");
  db.raw.exec("DELETE FROM world_provenance");
});

describe("the provenance setting", () => {
  it("is off in a world without a setting, and shown on the world, in lists and after changes", async () => {
    const get = async () =>
      (
        await readJson<{ provenance: boolean }>(
          await http(makeEnv(), "w-token", `/worlds/${WORLD_A}`),
        )
      ).provenance;
    const listed = async () =>
      (
        await readJson<{ worlds: Array<{ provenance: boolean }> }>(
          await http(makeEnv(), "w-token", "/worlds"),
        )
      ).worlds.map((world) => world.provenance);

    expect(await get()).toBe(false);
    expect(await listed()).toEqual([false]);
    const on = await setProvenance(WORLD_A, true);
    expect((await readJson<{ provenance: boolean }>(on)).provenance).toBe(true);
    expect(await get()).toBe(true);
    expect(await listed()).toEqual([true]);
    await setProvenance(WORLD_A, false);
    expect(await get()).toBe(false);
  });

  /** Creates a world and imports a fact with a source into it. */
  async function createAndImport(settings: object) {
    const created = await http(makeEnv(), "w-token", "/worlds", {
      method: "POST",
      body: JSON.stringify(settings),
    });
    expect(created.status).toBe(201);
    const { id, provenance } = await readJson<{
      id: string;
      provenance: boolean;
    }>(created);
    const stored = await http(makeEnv(), "w-token", `/worlds/${id}`);
    expect(await readJson(stored)).toMatchObject({ provenance });
    const imported = await call("w-token", `${id}/import`, {
      data: `<${CAR}> <${COLOR}> "red" .`,
      source: "crm",
    });
    expect(imported.status).toBe(200);
    return { id, provenance, answer: await readJson<object>(imported) };
  }

  it.each([{}, { provenance: true }])(
    "is on in a world created with %j",
    async (settings) => {
      const { id, provenance, answer } = await createAndImport(settings);
      expect(provenance).toBe(true);
      expect(answer).toEqual({ imported: { quads: 1, chunks: 0 } });
      const [row] = await read({}, "w-token", id);
      expect(row).toMatchObject({ type: "write", source: "crm" });
    },
  );

  it("stays off in a world created with it off", async () => {
    const { id, provenance, answer } = await createAndImport({
      provenance: false,
    });
    expect(provenance).toBe(false);
    expect(answer).toMatchObject({ sourceIgnored: true });
    const res = await call("w-token", `${id}/provenance`, { subject: CAR });
    expect(res.status).toBe(409);
  });

  it("stays off in an older world that is renamed, imported into, deleted and restored", async () => {
    await call("w-token", WORLD_A, { displayName: "New name" }, "PATCH");
    await importColor("red");
    await http(makeEnv(), "w-token", `/worlds/${WORLD_A}`, {
      method: "DELETE",
    });
    const restored = await call("admin-key", `${WORLD_A}/undelete`, {});
    expect(restored.status).toBe(200);
    expect(await readJson(restored)).toMatchObject({ provenance: false });
    expect(db.raw.prepare("SELECT * FROM world_provenance").all()).toEqual([]);
  });

  it("applies to the next write, with no records for what came before", async () => {
    await importColor("red");
    expect(
      db.raw
        .prepare("SELECT name FROM sqlite_master WHERE name = 'provenance'")
        .get(),
    ).toBeUndefined();

    // Set in the database only, as if another isolate had handled the PATCH.
    db.raw
      .prepare("INSERT INTO world_provenance VALUES (?, 1, 'now')")
      .run(WORLD_A);
    await importColor("blue");
    const rows = await read();
    expect(rows.map((row) => [row.object, row.type]).sort()).toEqual([
      ["blue", "write"],
      ["red", undefined],
    ]);
    const old = rows.find((row) => row.object === "red")!;
    expect(Object.keys(old).sort()).toEqual([
      "factId",
      "object",
      "predicate",
      "subject",
    ]);
  });
});

describe("a source that is not saved", () => {
  const FACT = "<urn:s> <urn:p> <urn:o> .";
  it.each([
    ["Turtle", { data: FACT }],
    [
      "JSON rows",
      {
        data: '[{"subject":"urn:s","predicate":"urn:p","object":"urn:o"}]',
        contentType: "application/json",
      },
    ],
    ["text", { data: "One line", contentType: "text/plain" }],
  ])("is named in the answer to an import of %s", async (_, body) => {
    const send = async (extra: object) => {
      const res = await call("w-token", `${WORLD_A}/import`, {
        ...body,
        ...extra,
      });
      expect(res.status).toBe(200);
      return readJson<object>(res);
    };
    expect(await send({ source: "crm" })).toHaveProperty("sourceIgnored", true);
    expect(await send({})).not.toHaveProperty("sourceIgnored");
    await setProvenance(WORLD_A, true);
    expect(await send({ source: "crm" })).not.toHaveProperty("sourceIgnored");
  });
});

describe("recording writes", () => {
  beforeEach(() => setProvenance(WORLD_A, true));

  it("stamps every write with its key, whatever the caller claims", async () => {
    const uid = await keyNamed("crm-token", "crm");
    const res = await importColor(
      "red",
      {
        source: "crm-sync",
        writer: "someone-else",
        provenance: { writer: "someone-else" },
      },
      "crm-token",
    );
    expect(res.status).toBe(200);
    const [row, ...rest] = await read();
    expect(rest).toEqual([]);
    expect(row).toEqual({
      factId: expect.stringMatching(/^q2\./),
      subject: CAR,
      predicate: COLOR,
      object: "red",
      type: "write",
      time: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      writerKeyId: uid,
      writerName: "crm",
      source: "crm-sync",
    });

    const fixer = await keyNamed("fix-token", "fixer");
    const fixed = await recolor("blue", "fix-token", CLAIMED_WRITER_HEADERS);
    expect(fixed.status).toBe(200);
    expect((await read())[0]).toMatchObject({ writerKeyId: fixer });

    // A key with no uid gets no writer; never one taken from the request.
    const keyless = { admin: false, namespace: "ns-1", scopes: ["data:write"] };
    expect(
      writeProvenance({ provenance: true }, keyless, "claimed")?.writer,
    ).toBeUndefined();
  });

  it("stamps JSON and text imports too", async () => {
    const uid = await keyNamed("feed-token", "feed");
    const json = JSON.stringify([
      { subject: CAR, predicate: COLOR, object: "red" },
    ]);
    const line = "a line of text";
    const chunk = `urn:wazoo:chunk:${(await sha256Hex(line)).slice(0, 32)}:0`;
    for (const [data, contentType, subject] of [
      [json, "application/json", CAR],
      [line, "text/plain", chunk],
    ]) {
      const res = await call("feed-token", `${WORLD_A}/import`, {
        data,
        contentType,
        source: "feed",
      });
      expect(res.status).toBe(200);
      const [row] = await read({ subject });
      expect(row).toMatchObject({ writerKeyId: uid, source: "feed" });
    }
  });

  it("stamps a SPARQL correction with its own key and links what it replaced", async () => {
    const importer = await keyNamed("import-token", "importer");
    const fixer = await keyNamed("fix-token", "fixer");
    await importColor("red", {}, "import-token");
    const [red] = await read();
    expect(red!.writerKeyId).toBe(importer);

    expect((await recolor("blue", "fix-token")).status).toBe(200);
    const rows = await read();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      object: "blue",
      writerKeyId: fixer,
      writerName: "fixer",
      replacesFactId: red!.factId,
    });
  });

  it("gives one row per event when a fact comes back", async () => {
    await importColor("red");
    await recolor("blue", "admin-key");
    await recolor("red", "admin-key");
    const rows = await read();
    expect(rows.map((row) => [row.type, row.writerKeyId === "admin"])).toEqual([
      ["write", true],
      ["remove", true],
      ["write", false],
    ]);
    expect(new Set(rows.map((row) => row.factId)).size).toBe(1);
    expect(await read({ limit: 2 })).toEqual(rows.slice(0, 2));
  });

  it("names a key after it is revoked, and the platform's key as admin", async () => {
    const uid = await keyNamed("once-token", "mcp");
    await importColor("red", {}, "once-token");
    db.raw
      .prepare("UPDATE api_keys SET revoked_at = 'now' WHERE uid = ?")
      .run(uid);
    expect((await read())[0]).toMatchObject({
      writerKeyId: uid,
      writerName: "mcp",
    });

    await recolor("blue", "admin-key");
    const [row] = await read();
    expect(row!.writerKeyId).toBe("admin");
    expect(row).not.toHaveProperty("writerName");
  });
});

describe("POST /worlds/{worldId}/provenance", () => {
  it("filters by predicate and limits the rows", async () => {
    await setProvenance(WORLD_A, true);
    const parts = Array.from(
      { length: 30 },
      (_, i) => `<${CAR}> <urn:part> "${i}" .`,
    );
    await call("w-token", `${WORLD_A}/import`, {
      data: [`<${CAR}> <${COLOR}> "red" .`, ...parts].join("\n"),
    });
    expect(await read()).toHaveLength(20);
    expect(await read({ limit: 100 })).toHaveLength(31);
    expect((await read({ predicate: COLOR })).map((r) => r.object)).toEqual([
      "red",
    ]);
    for (const limit of [0, 101]) {
      const res = await call("w-token", `${WORLD_A}/provenance`, {
        subject: CAR,
        limit,
      });
      expect(res.status).toBe(400);
    }
  });

  it("answers 409 while provenance is off, and keeps the records for later", async () => {
    await setProvenance(WORLD_A, true);
    await importColor("red");
    await setProvenance(WORLD_A, false);
    const res = await call("w-token", `${WORLD_A}/provenance`, {
      subject: CAR,
    });
    expect(res.status).toBe(409);
    expect((await readJson<ErrorBody>(res)).error.code).toBe(
      "PROVENANCE_NOT_ENABLED",
    );
    await setProvenance(WORLD_A, true);
    expect(await read()).toHaveLength(1);
  });

  it("needs data:read on the world, and never shows another world's records", async () => {
    await addWorld(WORLD_B, "ns-2");
    await keyNamed("other-token", "other", "ns-2");
    await addApiKey("write-only", "ns-1", ["data:write"]);
    await setProvenance(WORLD_A, true);
    await call("other-token", WORLD_B, { provenance: true }, "PATCH");
    await importColor("red");

    const status = async (token: string) =>
      (await call(token, `${WORLD_A}/provenance`, { subject: CAR })).status;
    expect(await status("other-token")).toBe(403);
    expect(await status("write-only")).toBe(403);
    expect(await status("no-such-key")).toBe(401);
    expect(await read({}, "other-token", WORLD_B)).toEqual([]);
  });
});
