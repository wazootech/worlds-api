import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@/env";
import { LIMITS } from "@/lib/abuse";
import { Reading } from "@/lib/connector/memory";
import { setWorldState } from "@/lib/embeddings/store";
import type { FactStore } from "@/lib/fact-store";
import {
  CONNECTED,
  SPARQL_SLOT_GRACE_MS,
  sparqlSlotsInUse,
} from "@/routes/sparql/concurrency";
import {
  addApiKey,
  addWorld,
  db,
  FakeVectorize,
  http,
  makeEnv,
  MODEL,
  useCleanupHarness,
} from "./helpers/byok-cleanup-harness";
import { Gate } from "./helpers/gate";
import { readJson, type ErrorBody } from "./helpers/json";
import { createSqliteD1 } from "./helpers/sqlite-d1";

/** Connected accounts, each with a database and a gate of its own. */
type Account = { gate: Gate; vectors: FakeVectorize; store: FactStore };
const accounts = new Map<string, Account>();
/** The gate of our own database. */
let ours: Gate;

vi.mock("@/lib/fact-store/connected", () => ({
  openConnectedStore: (_: Env, id: string) => accounts.get(id)!.store,
}));
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });
useCleanupHarness();

const worldOf = (place: number) => `w_${String(place).padStart(26, "0")}`;
/** Place 1 is the ordinary world of the harness, and the others are connected. */
const [ORDINARY, A, B, C] = [1, 2, 3, 4];
/** A second world of the account of A. */
const A2 = 5;
const ROWS = 640 * CONNECTED.maxRows;

const send = (place: number, path: string, body: object, env = ours.env()) =>
  http(
    env,
    place === ORDINARY ? "w-token" : `token-${place === A2 ? A : place}`,
    `/worlds/${worldOf(place)}/${path}`,
    { method: "POST", body: JSON.stringify(body) },
  );
const SELECT = "SELECT ?o { ?s :p ?o }";
const sparql = (place: number, query = SELECT, env?: Env) =>
  send(place, "sparql", { query: `PREFIX : <urn:> ${query}` }, env);

async function expectBusy(res: Response) {
  expect(res.status).toBe(503);
  expect(res.headers.get("Retry-After")).toBe("1");
  const { error } = await readJson<ErrorBody>(res);
  expect(error).toMatchObject({ code: "SERVER_BUSY", retryable: true });
  // Exports and imports can be what takes the room.
  expect(error.message).not.toMatch(/SPARQL/);
}
async function expectAnswer(res: Response) {
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('"1"');
}

/** Bytes that connected accounts can still take together. */
function room(): number {
  let bytes = 0;
  const readings: Reading[] = [];
  try {
    for (; bytes < 100_000_000; bytes += 1_000_000) {
      const reading = new Reading(`sto_probe${bytes}`);
      readings.push(reading);
      reading.add(1_000_000);
    }
  } catch {
    // Full.
  }
  for (const reading of readings) reading.close(false);
  return bytes;
}

/** A query on that world, which waits for its database until the gate opens. */
async function slowQuery(place: number) {
  const gate = accounts.get(`cdb_${place}`)?.gate ?? ours;
  gate.close();
  const response = sparql(place);
  await gate.arrived(1);
  return {
    finish: async () => {
      gate.open();
      return response;
    },
  };
}

beforeEach(async () => {
  ours = new Gate();
  db.raw.exec("DELETE FROM connected_databases");
  for (const place of [A, B, C]) {
    const gate = new Gate();
    const vectors = new FakeVectorize();
    accounts.set(`cdb_${place}`, {
      gate,
      vectors,
      store: {
        db: gate.wrap(createSqliteD1()),
        vectorize: vectors,
      } as unknown as FactStore,
    });
    db.raw
      .prepare("INSERT INTO connected_databases VALUES (?, ?, ?, '', '')")
      .run(`cdb_${place}`, `ns-${place}`, "connected");
    await addApiKey(`token-${place}`, `ns-${place}`, [
      "data:read",
      "data:write",
    ]);
    await addConnected(place, place);
  }
  await addConnected(A2, A);
  for (const place of [ORDINARY, A, A2, B, C]) {
    const data = '<urn:a> <urn:p> 1 . <urn:a> <urn:t> "Penguins glide" .';
    expect((await send(place, "import", { data })).status).toBe(200);
  }
});
afterEach(() => {
  expect(sparqlSlotsInUse()).toBe(0);
  expect(room()).toBeGreaterThanOrEqual(62_000_000);
});

async function addConnected(place: number, account: number) {
  await addWorld(worldOf(place), `ns-${account}`);
  db.raw
    .prepare(
      "UPDATE worlds SET database_id = ?, storage_id = ? WHERE world_id = ?",
    )
    .run(`cdb_${account}`, `sto_${account}`, worldOf(place));
}

describe("a connected account that answers slowly", () => {
  it("delays neither ordinary worlds nor another account", async () => {
    const slow = await slowQuery(A);
    await expectAnswer(await sparql(ORDINARY));
    await expectAnswer(await sparql(B));
    expect((await sparql(ORDINARY, "INSERT DATA { :b :p 2 }")).status).toBe(
      200,
    );
    await expectAnswer(await slow.finish());
  });

  it("runs next to another one and an ordinary world, and no further", async () => {
    const slow = [];
    for (const place of [A, B, ORDINARY]) slow.push(await slowQuery(place));
    expect(sparqlSlotsInUse()).toBe(3);
    // The memory of the isolate has a limit, so each kind has one too.
    await expectBusy(await sparql(C));
    await expectBusy(await sparql(ORDINARY));
    for (const { finish } of slow) await expectAnswer(await finish());
    await expectAnswer(await sparql(C));
  });

  it("runs one request at a time for all of its worlds", async () => {
    const slow = await slowQuery(A);
    await expectBusy(await sparql(A));
    await expectBusy(await sparql(A2));
    await expectAnswer(await slow.finish());
    await expectAnswer(await sparql(A2));
  });

  it("isn't delayed by an ordinary world", async () => {
    const slow = await slowQuery(ORDINARY);
    await expectAnswer(await sparql(A));
    await expectAnswer(await slow.finish());
  });

  it("gets its slot and memory back when a request never ends", async () => {
    const slow = [await slowQuery(A), await slowQuery(B)];
    await expectBusy(await sparql(C));
    const later = Date.now() + LIMITS.sparqlTimeoutMs + SPARQL_SLOT_GRACE_MS;
    const now = vi.spyOn(Date, "now").mockReturnValue(later);
    expect(room()).toBeGreaterThanOrEqual(62_000_000);
    await expectAnswer(await sparql(C));
    now.mockRestore();
    for (const { finish } of slow) await finish();
  });
});

describe("the memory of requests on connected worlds", () => {
  it("is part of what connected accounts share", async () => {
    const before = room();
    const slow = await slowQuery(A);
    const one = before - room();
    expect(one).toBeGreaterThanOrEqual(ROWS);
    const second = await slowQuery(B);
    expect(before - room()).toBeGreaterThanOrEqual(2 * ROWS);
    await slow.finish();
    await second.finish();
  });

  it("must have room before a request runs", async () => {
    const others = [30_000_000, 16_000_000].map((bytes, i) => {
      const reading = new Reading(`sto_other${i}`);
      reading.add(bytes);
      return reading;
    });
    await expectBusy(await sparql(A));
    await expectAnswer(await sparql(ORDINARY));
    for (const reading of others) reading.close(false);
    await expectAnswer(await sparql(A));
  });

  it("limits the rows of a request, and those of ordinary worlds stay", async () => {
    // Combines 32 facts with themselves twice: 32,768 rows and more.
    const facts = Array.from({ length: 32 }, (_, i) => `:x :q ${i} .`);
    const join = "SELECT (COUNT(*) AS ?n) { :x :q ?a . :x :q ?b . :x :q ?c }";
    for (const place of [ORDINARY, A]) {
      const insert = `INSERT DATA { ${facts.join(" ")} }`;
      expect((await sparql(place, insert)).status).toBe(200);
    }
    expect((await sparql(ORDINARY, join)).status).toBe(200);
    const refused = await sparql(A, join);
    expect(refused.status).toBe(400);
    const { error } = await readJson<ErrorBody>(refused);
    expect(error.message).toContain(`limit of ${CONNECTED.maxRows} rows`);
    const lower = ours.env({ SPARQL_MAX_ROWS: "10" });
    expect((await sparql(A, "ASK { :x :q ?a }", lower)).status).toBe(400);
  });
});

describe("the vector cleanup after an update", () => {
  it("keeps only its own connection busy", async () => {
    await setWorldState(makeEnv(), worldOf(A), "ready", MODEL);
    const { vectors, store } = accounts.get("cdb_2")!;
    await store.db
      .prepare("UPDATE chunks SET vector = x'00' WHERE world_id = ?")
      .bind(worldOf(A))
      .run();
    let clean = () => {};
    const cleaning = new Promise<void>((resolve) => {
      vectors.deleteByIds = async (ids) => {
        resolve();
        await new Promise<void>((done) => (clean = done));
        return { count: ids.length };
      };
    });
    const update = sparql(A, "DELETE WHERE { ?s :t ?o }");
    await cleaning;
    expect(room()).toBeGreaterThan(55_000_000);
    await expectBusy(await sparql(A));
    const slow = await slowQuery(B);
    await expectAnswer(await sparql(C));
    await expectAnswer(await sparql(ORDINARY));
    await slow.finish();
    clean();
    expect((await update).status).toBe(200);
  });
});
