import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@/env";
import { setCredential, setWorldState } from "@/lib/embeddings/store";
import { matchesETag } from "@/routes/import-export/export-etag";
import {
  addApiKey,
  addWorld,
  db,
  http,
  importTurtle,
  KEPT,
  makeEnv,
  MODEL,
  REMOVED,
  SECRET_KEY,
  sparql,
  useCleanupHarness,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";
import {
  asked,
  connect,
  openTestStore,
  placeWorld,
  useConnectedDatabase,
} from "./helpers/connected-database";
import { FORMATS, WHOLE } from "./helpers/export-harness";
import { envWith } from "./helpers/overlap";

vi.mock("@/lib/fact-store/connected", () => ({
  openConnectedStore: (env: Env, id: string) => openTestStore(env, id),
}));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
useCleanupHarness();
useConnectedDatabase();

beforeEach(async () => {
  for (const table of ["world_storage", "world_inference"])
    db.raw.exec(`DELETE FROM ${table}`);
  connect();
  await addWorld(WORLD_B, "ns-1");
  placeWorld(WORLD_B);
});

const NQUADS = "format=application/n-quads";
const FACTS = /\b(FROM|JOIN)\s+(quads|chunks)\b/;

/** An env that lists the SQL that our database runs, and reports each batch. */
function watched(afterBatch = async () => {}) {
  const ran: string[] = [];
  const DB = {
    ...db,
    prepare: (sql: string) => {
      ran.push(sql);
      return db.prepare(sql);
    },
    batch: async (statements: Parameters<typeof db.batch>[0]) => {
      const results = await db.batch(statements);
      await afterBatch();
      return results;
    },
  } as unknown as Env["DB"];
  const env = makeEnv({ DB, WORLD_STORAGE_LIMIT_BYTES: "1000000000" });
  return { env, ran };
}

describe.each([
  ["our database", WORLD_A],
  ["a connected database", WORLD_B],
])("the ETag of an export from %s", (_, world) => {
  const get = (query = NQUADS, etag?: string, token = "w-token") =>
    http(makeEnv(), token, `/worlds/${world}/export?${query}`, {
      headers: etag === undefined ? {} : { "If-None-Match": etag },
    });
  const tagOf = async (query?: string) => {
    const res = await get(query);
    expect(res.status).toBe(200);
    await res.text();
    return res.headers.get("ETag")!;
  };
  const send = async (path: string, body: unknown, method = "POST") => {
    const init = { method, body: JSON.stringify(body) };
    const res = await http(
      makeEnv(),
      "w-token",
      `/worlds/${world}${path}`,
      init,
    );
    expect(res.status).toBe(200);
  };
  const update = async (query: string) =>
    expect((await sparql(makeEnv(), world, query)).status).toBe(200);
  const add = async (...texts: string[]) =>
    expect((await importTurtle(makeEnv(), world, ...texts)).status).toBe(200);

  it("answers 304 without reading facts while nothing changed", async () => {
    await add(KEPT);
    const tag = await tagOf();
    expect(tag).toMatch(/^W\/"[0-9a-f]{64}"$/);

    const request = async (etag?: string) => {
      const { env, ran } = watched();
      asked.length = 0;
      const path = `/worlds/${world}/export?${NQUADS}`;
      const headers = etag ? { "If-None-Match": etag } : undefined;
      const res = await http(env, "w-token", path, { headers });
      const facts = [...ran, ...asked].filter((sql) => FACTS.test(sql));
      return { res, facts };
    };
    const same = await request(tag);
    expect(same.res.status).toBe(304);
    expect(await same.res.text()).toBe("");
    expect(same.res.headers.get("ETag")).toBe(tag);
    expect(same.facts).toEqual([]);
    const other = await request('"other"');
    expect(other.res.status).toBe(200);
    expect(await other.res.text()).toContain(KEPT);
    expect(other.facts).not.toEqual([]);
  });

  it("changes with an insert, a delete and a new setting", async () => {
    const tags = [await tagOf()];
    await add(KEPT);
    tags.push(await tagOf());
    await update('INSERT DATA { <urn:a> <urn:p> "1" }');
    tags.push(await tagOf());
    await update('DELETE DATA { <urn:a> <urn:p> "1" }');
    tags.push(await tagOf());
    await send("", { shacl: false }, "PATCH");
    tags.push(await tagOf());
    expect(new Set(tags).size).toBe(tags.length);
    expect((await get(NQUADS, tags.join(", "))).status).toBe(304);
    expect((await get(NQUADS, tags.slice(0, -1).join(", "))).status).toBe(200);
  });

  it("changes when inferred facts change", async () => {
    const TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
    const SUBCLASS = "http://www.w3.org/2000/01/rdf-schema#subClassOf";
    await update(
      `INSERT DATA { <urn:a> <${TYPE}> <urn:Cat> . <urn:Cat> <${SUBCLASS}> <urn:Animal> }`,
    );
    const query = `${NQUADS}&includeInferred=true`;
    const inferred = `<urn:a> <${TYPE}> <urn:Animal>`;
    const off = await tagOf(query);
    await send("", { inference: { enabled: true } }, "PATCH");
    const on = await tagOf(query);
    expect(await (await get(query)).text()).not.toContain(inferred);
    await send("/infer", {});
    const filled = await tagOf(query);
    expect(await (await get(query)).text()).toContain(inferred);
    await send("", { inference: { enabled: false } }, "PATCH");
    const offAgain = await tagOf(query);
    expect(new Set([off, on, filled, offAgain]).size).toBe(4);
  });

  it("is never the same for two exports with other options", async () => {
    await add(KEPT, REMOVED);
    const queries = FORMATS.flatMap((format) =>
      ["", "&limit=1", "&offset=1", "&limit=1&offset=1"].flatMap((page) =>
        ["", "&includeInferred=true"].map(
          (inferred) =>
            `format=${encodeURIComponent(format)}${page}${inferred}`,
        ),
      ),
    );
    const tags: string[] = [];
    for (const query of queries) tags.push(await tagOf(query));
    expect(new Set(tags).size).toBe(56);
    // The parameters left out mean the same as their defaults.
    expect(await tagOf("limit=1000&offset=0&includeInferred=false")).toBe(
      await tagOf(""),
    );
  });

  it("is too old after a write during the export", async () => {
    await add(
      ...Array.from({ length: 12 }, (_, i) => `${i}:`.padEnd(1e5, "x")),
    );
    const res = await get(`${NQUADS}&${WHOLE}`);
    const tag = res.headers.get("ETag")!;
    // Its body comes in several reads, and this fact sorts among the last ones.
    const late = Array.from(
      { length: 50 },
      (_, i) => `<urn:late> <urn:p> ${i}`,
    );
    await update(`INSERT DATA { ${late.join(" . ")} }`);
    expect(await res.text()).toContain("<urn:late>");
    const next = await get(`${NQUADS}&${WHOLE}`, tag);
    expect(next.status).toBe(200);
    expect(next.headers.get("ETag")).not.toBe(tag);
  });

  it("is read before the facts", async () => {
    await add(KEPT);
    await tagOf();
    const { env, ran } = watched();
    asked.length = 0;
    await http(env, "w-token", `/worlds/${world}/export?${NQUADS}`);
    const sql = world === WORLD_A ? ran : asked;
    const version = sql.findIndex((text) => text.includes("world_versions"));
    expect(version).toBeGreaterThan(-1);
    expect(version).toBeLessThan(sql.findIndex((text) => FACTS.test(text)));
  });

  it("never turns a refusal into 304", async () => {
    await add(KEPT);
    const tag = await tagOf();
    await addApiKey("other-token", "ns-2", ["data:read"]);
    await addApiKey("write-token", "ns-1", ["data:write"]);
    const refusals = async (status: number, token: string, query = NQUADS) => {
      const plain = await get(query, undefined, token);
      expect(plain.status).toBe(status);
      const body = await plain.text();
      for (const etag of [tag, "*"]) {
        const res = await get(query, etag, token);
        expect([res.status, await res.text()]).toEqual([status, body]);
        expect(res.headers.get("ETag")).toBeNull();
      }
    };
    await refusals(401, "no-such-token");
    await refusals(403, "other-token");
    await refusals(403, "write-token");
    await refusals(400, "w-token", `${NQUADS}&limit=0`);
    db.raw.exec("UPDATE worlds SET state = 'suspended'");
    await refusals(404, "w-token");
    db.raw.exec("DELETE FROM worlds");
    await refusals(404, "w-token");
  });

  it("is missing with vectors, which a reindex changes unseen", async () => {
    await setCredential(makeEnv(), "ns-1", "openai", SECRET_KEY);
    await setWorldState(makeEnv(), world, "ready", MODEL);
    await add(KEPT);
    const tag = await tagOf();
    await send("/reindex", {});
    expect(await tagOf()).toBe(tag);
    for (const etag of [tag, "*"]) {
      const res = await get(`${NQUADS}&vectors=true`, etag);
      expect(res.status).toBe(200);
      expect(res.headers.get("ETag")).toBeNull();
      expect(await res.text()).toContain("#wazoo-vector-1");
    }
  });
});

it("changes with each batch of a large import", async () => {
  const tags: Array<string | null> = [];
  const path = `/worlds/${WORLD_A}/export?${NQUADS}&limit=1`;
  const { env } = watched(async () => {
    const res = await http(makeEnv(), "w-token", path);
    tags.push(res.headers.get("ETag"));
  });
  const data = Array.from(
    { length: 3_000 },
    (_, i) => `<urn:s${i}> <urn:p> "${i}" .`,
  ).join("\n");
  const init = { method: "POST", body: JSON.stringify({ data }) };
  const res = await http(env, "w-token", `/worlds/${WORLD_A}/import`, init);
  expect(res.status).toBe(200);
  expect(tags.length).toBeGreaterThan(2);
  expect(tags).not.toContain(null);
  expect(new Set(tags).size).toBe(tags.length);
});

it("is missing when the world is suspended just before the version is read", async () => {
  const path = `/worlds/${WORLD_A}/export?${NQUADS}`;
  expect((await importTurtle(makeEnv(), WORLD_A, KEPT)).status).toBe(200);
  const { env, ran } = envWith("AS stamp", async () =>
    db.raw.exec("UPDATE worlds SET state = 'suspended'"),
  );
  const headers = { "If-None-Match": "*" };
  const res = await http(env, "w-token", path, { headers });
  expect([ran(), res.status]).toEqual([true, 200]);
  expect(res.headers.get("ETag")).toBeNull();
});

it.each([
  [undefined, false],
  ["", false],
  ['"b"', false],
  ["a", false],
  ['"*"', false],
  ['W/"a"', true],
  ['"a"', true],
  ['"b", W/"a","c"', true],
  [" * ", true],
])("compares If-None-Match %s weakly: %s", (header, matches) => {
  expect(matchesETag(header, 'W/"a"')).toBe(matches);
});
