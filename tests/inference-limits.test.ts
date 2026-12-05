import { beforeEach, describe, expect, it, vi } from "vitest";
import { INFERENCE_LIMITS, withInferenceLimits } from "@/lib/inference";
import { clearSdkCache } from "@/lib/world-db";
import {
  db,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

// Runs the real @wazootech/worlds-cloudflare engine and reasoner.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

useCleanupHarness();

const call = (
  path: string,
  body: unknown,
  method = "POST",
  token = "w-token",
) =>
  http(makeEnv(), token, `/worlds/${path}`, {
    method,
    body: JSON.stringify(body),
  });
const setInference = (inference: object) =>
  call(WORLD_A, { inference }, "PATCH");
const importData = (data: string, extra = {}) =>
  call(`${WORLD_A}/import`, { data, ...extra });
const update = (query: string) => call(`${WORLD_A}/sparql`, { query });
const infer = () => call(`${WORLD_A}/infer`, {});

const NEXT = "<http://example.org/next>";
const TRANSITIVE = `${NEXT} a <http://www.w3.org/2002/07/owl#TransitiveProperty> .\n`;
const links = (count: number) =>
  Array.from(
    { length: count },
    (_, i) => `<urn:c${i}> ${NEXT} <urn:c${i + 1}> .`,
  );
/** More than the limits allow to infer. */
const TOO_MUCH = TRANSITIVE + links(400).join("\n");

const stored = () =>
  JSON.stringify(
    ["quads", "chunks"].map((table) =>
      db.raw.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    ),
  );

async function refused(res: Response, option: string) {
  const { error } = await readJson<{
    error: { code: string; message: string };
  }>(res);
  expect([res.status, error.code]).toEqual([422, "INFERENCE_SIZE_GUARD"]);
  expect(error.message).toContain(option);
}

beforeEach(async () => {
  db.raw.exec("DELETE FROM world_inference");
  expect((await importData("<urn:a> <urn:b> <urn:c> .")).status).toBe(200);
});

describe("a write that inference needs too much for", () => {
  const WRITES = {
    "a Turtle import": () => importData(TOO_MUCH),
    "a replace import": () => importData(TOO_MUCH, { mode: "replace" }),
    "an import of plain text": () =>
      importData(
        Array.from({ length: 1200 }, (_, i) => `Line ${i}`).join("\n"),
        { contentType: "text/plain" },
      ),
    "a SPARQL update": () => update(`INSERT DATA { ${TOO_MUCH} }`),
    "a SPARQL update in two parts": () =>
      update(
        `INSERT DATA { <urn:x> <urn:y> <urn:z> } ; INSERT DATA { ${TOO_MUCH} }`,
      ),
  };

  for (const [name, write] of Object.entries(WRITES)) {
    it(`${name} answers 422 and stores nothing`, async () => {
      await setInference({ enabled: true });
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const before = stored();
      await refused(await write(), "max");
      expect(stored()).toBe(before);
      expect(logged).not.toHaveBeenCalled();
      // The same write is fine without inference.
      await setInference({ enabled: false });
      expect((await write()).status).toBe(200);
    });
  }

  it("a back-fill answers 422 and stores nothing", async () => {
    expect((await importData(TOO_MUCH)).status).toBe(200);
    await setInference({ enabled: true });
    const before = stored();
    await refused(await infer(), "maxDerivedQuads");
    expect(stored()).toBe(before);
  });
});

describe("maxAssertedQuads", () => {
  const LIMIT = INFERENCE_LIMITS.maxAssertedQuads;

  it("is the world's own when it is lower", async () => {
    await setInference({ enabled: true, maxAssertedQuads: 3 });
    expect((await importData("<urn:d> <urn:b> <urn:c> .")).status).toBe(200);
    await refused(await importData(links(2).join("\n")), "maxAssertedQuads");
    await refused(await update(`INSERT DATA { ${links(2).join("\n")} }`), "3");
  });

  it("is lowered in every answer, and accepted as sent", async () => {
    const inference = { enabled: true, maxAssertedQuads: 5_000_000 };
    const shown = async (res: Response) =>
      (await readJson<{ inference: object }>(res)).inference;
    const lowered = { enabled: true, maxAssertedQuads: LIMIT };
    expect(await shown(await setInference(inference))).toEqual(lowered);
    expect(
      await shown(await http(makeEnv(), "w-token", `/worlds/${WORLD_A}`)),
    ).toEqual(lowered);
    const created = await http(makeEnv(), "w-token", "/worlds", {
      method: "POST",
      body: JSON.stringify({ inference }),
    });
    expect(await shown(created)).toEqual(lowered);
    const row = db.raw
      .prepare("SELECT max_asserted_quads AS n FROM world_inference")
      .get() as { n: number };
    expect(row.n).toBe(5_000_000);
  });

  it("is lowered for a world that has stored a higher one", async () => {
    db.raw
      .prepare(
        "INSERT INTO world_inference (world_id, enabled, max_asserted_quads, update_time) VALUES (?, 1, 5000000, '')",
      )
      .run(WORLD_A);
    const insert = db.raw.prepare(
      "INSERT INTO quads (world_id, quad_id, s, s_type, p, o, o_type, o_datatype, o_lang, g, g_type) VALUES (?, ?, ?, 'NamedNode', 'urn:p', 'urn:o', 'NamedNode', '', '', '', 'DefaultGraph')",
    );
    db.raw.exec("BEGIN");
    for (let i = 0; i < LIMIT; i++) insert.run(WORLD_A, `q${i}`, `urn:s${i}`);
    db.raw.exec("COMMIT");
    clearSdkCache();
    await refused(await infer(), "maxAssertedQuads");
    await refused(
      await update("INSERT DATA { <urn:d> <urn:b> <urn:c> }"),
      "max",
    );
  });
});

describe("withInferenceLimits", () => {
  it("adds the server's limits to the world's setting", () => {
    expect(withInferenceLimits({ enabled: true, graphs: "union" })).toEqual({
      ...INFERENCE_LIMITS,
      enabled: true,
      graphs: "union",
    });
    expect(
      withInferenceLimits({ enabled: true, maxAssertedQuads: 7 })
        .maxAssertedQuads,
    ).toBe(7);
  });

  it("can't be loosened by anything stored with the setting", () => {
    const setting = { enabled: true, maxWork: Number.MAX_SAFE_INTEGER };
    expect(withInferenceLimits(setting).maxWork).toBe(INFERENCE_LIMITS.maxWork);
  });
});
