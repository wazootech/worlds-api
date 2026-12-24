import { describe, expect, it, vi } from "vitest";
import type { Env } from "@/env";
import { fromBindings } from "@/env";
import { LIMITS, sparqlMaxConcurrent } from "@/lib/abuse";
import {
  SPARQL_SLOT_GRACE_MS,
  sparqlSlotsInUse,
} from "@/routes/sparql/concurrency";
import {
  db,
  executionCtx,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";
import { readJson, type ErrorBody } from "./helpers/json";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

type Statement = {
  __sql: string;
  bind(...values: unknown[]): Statement;
  all(): Promise<unknown>;
  first(): Promise<unknown>;
};

/**
 * Gate stands between the engine and the quads. While it is closed every read
 * of them waits, so a request stays inside the engine, holding its slot.
 */
class Gate {
  private closed = false;
  failure?: Error;
  private reached = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly watchers: (() => void)[] = [];

  /** env returns the variables of a Worker whose database reads pass the gate. */
  env(overrides: Partial<Env> = {}): Env {
    const wrap = (statement: Statement): Statement => {
      const pass = async () => {
        if (/\bquads\b/.test(statement.__sql)) await this.pass();
      };
      return {
        ...statement,
        bind: (...values) => wrap(statement.bind(...values)),
        all: async () => (await pass(), statement.all()),
        first: async () => (await pass(), statement.first()),
      };
    };
    const database = {
      ...db,
      prepare: (sql: string) => wrap(db.prepare(sql) as Statement),
    };
    return makeEnv({ DB: database as unknown as Env["DB"], ...overrides });
  }

  /** close makes reads wait from now on, and counts them from zero. */
  close(): void {
    this.closed = true;
    this.reached = 0;
  }

  /** arrived resolves once that many reads have reached the gate since it closed. */
  async arrived(count: number): Promise<void> {
    while (this.reached < count) {
      await new Promise<void>((resolve) => this.watchers.push(resolve));
    }
  }

  open(): void {
    this.closed = false;
    for (const resolve of this.waiting.splice(0)) resolve();
  }

  private async pass(): Promise<void> {
    if (this.failure) throw this.failure;
    this.reached++;
    for (const resolve of this.watchers.splice(0)) resolve();
    if (this.closed) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
  }
}

const sparql = (env: Env, query: string, signal?: AbortSignal) =>
  http(env, "w-token", `/worlds/${WORLD_A}/sparql`, {
    method: "POST",
    body: JSON.stringify({ query: `PREFIX : <urn:> ${query}` }),
    signal,
  });

const SELECT = "SELECT ?o { ?s :p ?o }";

async function load(env: Env) {
  const res = await http(env, "w-token", `/worlds/${WORLD_A}/import`, {
    method: "POST",
    body: JSON.stringify({ data: "<urn:a> <urn:p> 1 . <urn:b> <urn:p> 2 ." }),
  });
  expect(res.status).toBe(200);
}

async function expectBusy(res: Response) {
  expect(res.status).toBe(503);
  expect(res.headers.get("Retry-After")).toBe("1");
  const { error } = await readJson<ErrorBody>(res);
  expect(error).toMatchObject({ code: "SERVER_BUSY", retryable: true });
  expect(error.message).toMatch(/busy/);
  expect(error.message).toMatch(/try again/i);
}

/** expectFree checks that no slot is held and that the next query is answered. */
async function expectFree(env: Env) {
  expect(sparqlSlotsInUse()).toBe(0);
  expect((await sparql(env, SELECT)).status).toBe(200);
  expect(sparqlSlotsInUse()).toBe(0);
}

describe("SPARQL requests running at once", () => {
  it("refuses a second request at once while one runs, then takes the next", async () => {
    const gate = new Gate();
    const env = gate.env();
    await load(env);
    gate.close();
    const first = sparql(env, SELECT);
    await gate.arrived(1);
    expect(sparqlSlotsInUse()).toBe(1);
    await expectBusy(await sparql(env, SELECT));
    await expectBusy(await sparql(env, "INSERT DATA { :c :p 3 }"));
    gate.open();
    expect((await first).status).toBe(200);
    await expectFree(env);
  });

  it("runs as many at once as SPARQL_MAX_CONCURRENT allows", async () => {
    const gate = new Gate();
    const env = gate.env({ SPARQL_MAX_CONCURRENT: "3" });
    await load(env);
    gate.close();
    const running = [1, 2, 3].map(() => sparql(env, SELECT));
    await gate.arrived(3);
    await expectBusy(await sparql(env, SELECT));
    gate.open();
    for (const res of await Promise.all(running)) expect(res.status).toBe(200);
    await expectFree(env);
  });

  it.each([
    ["an answer", SELECT, {}, 200],
    ["an update", "INSERT DATA { :c :p 3 }", {}, 200],
    ["a query that does not parse", "SELECT {", {}, 400],
    ["the row limit", SELECT, { SPARQL_MAX_ROWS: "1" }, 400],
    [
      "an update past the row limit",
      "INSERT { ?s :q ?o } WHERE { ?s :p ?o }",
      { SPARQL_MAX_ROWS: "1" },
      400,
    ],
    ["the size limit", SELECT, { SPARQL_MAX_RESPONSE_BYTES: "10" }, 400],
  ] as const)("frees the slot after %s", async (_, query, vars, status) => {
    const gate = new Gate();
    const env = gate.env(vars);
    await load(env);
    expect((await sparql(env, query)).status).toBe(status);
    await expectFree(gate.env());
  });

  it("frees the slot when the store fails", async () => {
    const gate = new Gate();
    const env = gate.env();
    await load(env);
    gate.failure = new Error("the store is down");
    expect((await sparql(env, SELECT)).status).not.toBe(200);
    gate.failure = undefined;
    await expectFree(env);
  });

  it("frees the slot when the time limit passes", async () => {
    const gate = new Gate();
    const env = gate.env({ SPARQL_TIMEOUT_MS: "1" });
    await load(env);
    gate.close();
    const slow = sparql(env, SELECT);
    // The query can time out before its first read reaches the gate.
    try {
      const earlyResponse = await Promise.race([slow, gate.arrived(1)]);
      if (!earlyResponse) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      gate.open();
    }
    const response = await slow;
    expect(response.status).toBe(504);
    const { error } = await readJson<ErrorBody>(response);
    expect(error).toMatchObject({ code: "QUERY_TIMEOUT", retryable: false });
    await expectFree(gate.env());
  });

  it("frees a query's slot when its client goes away, while the store hangs", async () => {
    const gate = new Gate();
    const env = gate.env();
    await load(env);
    gate.close();
    const client = new AbortController();
    const gone = sparql(env, SELECT, client.signal);
    await gate.arrived(1);
    client.abort();
    await Promise.resolve(gone).catch(() => undefined);
    expect(sparqlSlotsInUse()).toBe(0);
    gate.open();
    await expectFree(env);
  });

  it("finishes an update whose client goes away", async () => {
    const gate = new Gate();
    const env = gate.env();
    await load(env);
    const kept = vi.spyOn(executionCtx, "waitUntil");
    gate.close();
    const client = new AbortController();
    const update = "DELETE { ?s :p 1 } INSERT { ?s :p 3 } WHERE { ?s :p 1 }";
    const gone = sparql(env, update, client.signal);
    await gate.arrived(1);
    client.abort();
    expect(sparqlSlotsInUse()).toBe(1);
    // The runtime goes on only for what it was given.
    expect(kept).toHaveBeenCalledTimes(1);
    const [work] = kept.mock.calls[0];
    kept.mockRestore();
    gate.open();
    await work;
    await Promise.resolve(gone).catch(() => undefined);
    const answer = await sparql(env, SELECT);
    expect(await answer.text()).toMatch(/"3"/);
    await expectFree(env);
  });

  it.each([
    ["the response is built", (value: unknown) => isResult(value)],
    ["even the error can't be answered", () => true],
  ])("frees the slot when it throws while %s", async (_, fails) => {
    const gate = new Gate();
    const env = gate.env();
    await load(env);
    const stringify = JSON.stringify;
    vi.spyOn(JSON, "stringify").mockImplementation((value, ...rest) => {
      if (sparqlSlotsInUse() > 0 && fails(value)) throw new Error("no JSON");
      return stringify(value, ...(rest as [never]));
    });
    const res = await sparql(env, SELECT);
    expect(res.status).not.toBe(200);
    vi.mocked(JSON.stringify).mockRestore();
    await expectFree(env);
  });

  it("takes back the slot of a request that never ends", async () => {
    const gate = new Gate();
    const env = gate.env();
    await load(env);
    gate.close();
    void sparql(env, SELECT);
    await gate.arrived(1);
    await expectBusy(await sparql(env, SELECT));
    const later = Date.now() + LIMITS.sparqlTimeoutMs + SPARQL_SLOT_GRACE_MS;
    vi.spyOn(Date, "now").mockReturnValue(later);
    const next = sparql(env, SELECT);
    await gate.arrived(2);
    gate.open();
    expect((await next).status).toBe(200);
  });
});

function isResult(value: unknown): boolean {
  return typeof value === "object" && value !== null && "head" in value;
}

describe("SPARQL_MAX_CONCURRENT", () => {
  const read = (value?: unknown) =>
    sparqlMaxConcurrent(fromBindings({ SPARQL_MAX_CONCURRENT: value }) as Env);

  it("is read from the Worker's variables", () => {
    expect(read("4")).toBe(4);
    expect(read(4)).toBe(4);
  });

  it.each([undefined, "", "0", 0, "-1", "none", "NaN", "Infinity"])(
    "keeps the default of 1 when it is not a positive number: %s",
    (value) => {
      expect(LIMITS.sparqlMaxConcurrent).toBe(1);
      expect(read(value)).toBe(1);
    },
  );
});
