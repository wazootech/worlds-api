import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  db,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

// Runs the real @wazootech/worlds-cloudflare engine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

const FACT = "<urn:s> <urn:p> <urn:o> .";

const call = (token: string, path: string, body: unknown, method = "POST") =>
  http(makeEnv(), token, `/worlds/${path}`, {
    method,
    body: JSON.stringify(body),
  });

beforeEach(() => {
  db.raw.exec("DROP TABLE IF EXISTS provenance");
  db.raw.exec("DELETE FROM world_provenance");
});

describe("provenance in a world", () => {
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
      data: FACT,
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
      const res = await call("w-token", `${id}/provenance`, {
        subject: "urn:s",
      });
      expect(await readJson(res)).toMatchObject({
        records: [{ type: "write", source: "crm" }],
      });
    },
  );

  it("stays off in a world created with it off", async () => {
    const { id, provenance, answer } = await createAndImport({
      provenance: false,
    });
    expect(provenance).toBe(false);
    expect(answer).toMatchObject({ sourceIgnored: true });
    const res = await call("w-token", `${id}/provenance`, { subject: "urn:s" });
    expect(res.status).toBe(409);
  });

  it("stays off in an older world that is renamed, imported into, deleted and restored", async () => {
    await call("w-token", WORLD_A, { displayName: "New name" }, "PATCH");
    await call("w-token", `${WORLD_A}/import`, { data: FACT, source: "crm" });
    await http(makeEnv(), "w-token", `/worlds/${WORLD_A}`, {
      method: "DELETE",
    });
    const restored = await call("admin-key", `${WORLD_A}/undelete`, {});
    expect(restored.status).toBe(200);
    expect(await readJson(restored)).toMatchObject({ provenance: false });
    expect(db.raw.prepare("SELECT * FROM world_provenance").all()).toEqual([]);
  });
});

describe("a source that is not saved", () => {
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
    await call("w-token", WORLD_A, { provenance: true }, "PATCH");
    expect(await send({ source: "crm" })).not.toHaveProperty("sourceIgnored");
  });
});
