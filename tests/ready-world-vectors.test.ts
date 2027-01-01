import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@/env";
import { becomeReady, noteWrite } from "@/lib/embeddings/missed-vectors";
import {
  getWorldState,
  setCredential,
  setWorldState,
} from "@/lib/embeddings/store";
import {
  chunkRows,
  db,
  executionCtx,
  fetchMock,
  makeEnv,
  MODEL,
  SECRET_KEY,
  useCleanupHarness,
  vectorize,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";

// The real engine, on two instances with one database. The world's state is
// changed on one of them, and the other one must notice.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

const OTHER_MODEL = "openai/text-embedding-3-large";
const WORLD = { worldId: WORLD_A, embeddingModel: MODEL };
const FIRST = "Penguins glide through icy water";
const SECOND = "Wombats produce cube shaped droppings";
const THIRD = "Otters hold hands while they sleep";

let env: Env;

/** newInstance loads the app again, so each instance has its own caches. */
async function newInstance(own: Env = env) {
  vi.resetModules();
  const { default: app } = await import("@/app");
  const send = async (path: string, method: string, body?: unknown) => {
    const res = await app.request(
      `/worlds/${WORLD_A}${path}`,
      {
        method,
        headers: {
          "content-type": "application/json",
          authorization: "Bearer w-token",
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      },
      own as unknown as Record<string, unknown>,
      executionCtx,
    );
    expect(res.status).toBe(200);
    return (await res.json()) as any;
  };
  const insert = (facts: string) =>
    send("/sparql", "POST", { query: `INSERT DATA { ${facts} }` });
  return {
    import: (text: string) => send("/import", "POST", { data: fact(text) }),
    insert,
    update: (text: string) => insert(fact(text)),
    reindex: async () => (await send("/reindex", "POST")).status as string,
    setModel: (embeddingModel: string) => send("", "PATCH", { embeddingModel }),
    search: async () =>
      (await send("/search", "POST", { query: "water" })).mode,
    status: async () => (await send("", "GET")).embeddingStatus as string,
  };
}

const fact = (text: string) =>
  `<urn:s:${text.split(" ")[0]}> <http://schema.org/description> "${text}" .`;

const withoutVector = () =>
  chunkRows(WORLD_A)
    .filter((row) => !row.has_vec)
    .map((row) => row.value);

/** The models that the provider was asked for, in order. */
const modelsUsed = () =>
  fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).model);

/** whileEmbedding runs `work` before the provider answers its next call. */
function whileEmbedding(work: () => Promise<unknown>) {
  const answer = fetchMock.getMockImplementation() as typeof fetch;
  fetchMock.mockImplementationOnce(async (url: string, init: RequestInit) => {
    await work();
    return answer(url, init);
  });
}

const setKeyStatus = (status: string) =>
  db.raw.prepare("UPDATE embedding_credentials SET status = ?").run(status);

/** beforeNext runs `work` before the next statement or batch that matches. */
function beforeNext(
  target: "batch" | "prepare",
  matches: (argument: unknown) => boolean,
  work: () => Promise<unknown>,
): Env {
  let done = false;
  const late = <T extends object>(object: T, names: string[]): T =>
    new Proxy(object, {
      get(inner, name) {
        const value = Reflect.get(inner, name) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const call = () => Reflect.apply(value, inner, args) as unknown;
          if (name === "bind") return late(call() as object, names);
          if (!names.includes(String(name))) return call();
          if (done) return call();
          done = true;
          return work().then(call);
        };
      },
    });
  const DB = new Proxy(db, {
    get(inner, name) {
      const value = Reflect.get(inner, name) as unknown;
      if (typeof value !== "function") return value;
      return (argument: unknown) => {
        const call = () => Reflect.apply(value, inner, [argument]) as unknown;
        if (done || name !== target || !matches(argument)) return call();
        if (target === "prepare") {
          return late(call() as object, ["first", "all", "run"]);
        }
        done = true;
        return work().then(call);
      };
    },
  });
  return makeEnv({ DB: DB as unknown as Env["DB"] });
}

beforeEach(async () => {
  env = makeEnv();
  await setCredential(env, "ns-1", "openai", SECRET_KEY);
});

describe("a state changed on another instance", () => {
  /** `b` has an SDK from before `a` made the world ready. */
  async function madeReady() {
    const a = await newInstance();
    const b = await newInstance();
    await b.import(FIRST);
    expect(await b.search()).toBe("keyword");
    expect(await a.reindex()).toBe("completed");
    expect(await a.status()).toBe("ready");
    return { a, b };
  }

  it("gives vectors to the next import and update after a reindex", async () => {
    const { b } = await madeReady();
    await b.import(SECOND);
    await b.update(THIRD);
    expect(withoutVector()).toEqual([]);
    expect(vectorize.texts(WORLD_A).sort()).toEqual(
      [FIRST, SECOND, THIRD].sort(),
    );
    expect(await b.status()).toBe("ready");
  });

  it("searches the vectors at once", async () => {
    const { b } = await madeReady();
    expect(await b.search()).toBe("hybrid");
  });

  it("uses the new model at once, and none before the reindex", async () => {
    const { a, b } = await madeReady();
    await b.import(SECOND);
    await b.search();
    await a.setModel(OTHER_MODEL);
    fetchMock.mockClear();
    await b.import(THIRD);
    expect(await b.search()).toBe("keyword");
    expect(modelsUsed()).toEqual([]);

    expect(await a.reindex()).toBe("completed");
    fetchMock.mockClear();
    await b.update("Quokkas smile at cameras");
    expect(await b.search()).toBe("hybrid");
    expect(modelsUsed()).toEqual([
      "text-embedding-3-large",
      "text-embedding-3-large",
    ]);
    expect(await b.status()).toBe("ready");
  });

  it("stops the use of vectors at once when the world is stale", async () => {
    const { b } = await madeReady();
    expect(await b.search()).toBe("hybrid");
    await setWorldState(env, WORLD_A, "stale", MODEL);
    expect(await b.search()).toBe("keyword");
  });
});

describe("a ready world whose key is not usable", () => {
  let instance: Awaited<ReturnType<typeof newInstance>>;

  beforeEach(async () => {
    instance = await newInstance();
    await instance.import(FIRST);
    expect(await instance.reindex()).toBe("completed");
    setKeyStatus("invalid");
  });

  it.each(["import", "update"] as const)(
    "is partial after an %s of text, until a reindex",
    async (write) => {
      await instance[write](SECOND);
      expect(withoutVector()).toEqual([SECOND]);
      expect(await instance.status()).toBe("invalid");
      setKeyStatus("active");
      expect(await instance.status()).toBe("partial");
      expect(await instance.reindex()).toBe("completed");
      expect(await instance.status()).toBe("ready");
      expect(withoutVector()).toEqual([]);
    },
  );

  it("stays ready after a write without text", async () => {
    await instance.import(FIRST);
    setKeyStatus("active");
    expect(await instance.status()).toBe("ready");
  });
});

describe("a write that overlaps the end of a reindex", () => {
  it("leaves the world partial when its text came during the reindex", async () => {
    const a = await newInstance();
    const b = await newInstance();
    await a.import(FIRST);
    whileEmbedding(async () => {
      // The reindex has read the facts, and clears the index after this.
      await b.import(THIRD);
    });
    expect(await a.reindex()).toBe("in_progress");
    expect(await a.status()).toBe("partial");
    // From now on writes get vectors, so the next call finishes.
    await b.import(SECOND);
    expect(await a.reindex()).toBe("completed");
    expect(withoutVector()).toEqual([]);
    expect(vectorize.texts(WORLD_A).sort()).toEqual(
      [FIRST, SECOND, THIRD].sort(),
    );
    expect(chunkRows(WORLD_A)).toHaveLength(3);
    expect(await a.status()).toBe("ready");
  });

  it("becomes ready when only facts without text came during the reindex", async () => {
    const a = await newInstance();
    const b = await newInstance();
    await a.import(FIRST);
    whileEmbedding(async () => {
      await b.insert(
        `<urn:n> <urn:p> 5, "", " \\t\\u00A0", true, <urn:o>, "2027-01-01"^^<http://www.w3.org/2001/XMLSchema#date> .`,
      );
    });
    expect(await a.reindex()).toBe("completed");
    expect(await a.status()).toBe("ready");
  });

  it.each(["import", "update"] as const)(
    "leaves the world partial when an %s is stored after it",
    async (write) => {
      const a = await newInstance();
      let armed = false;
      const late = await newInstance(
        beforeNext(
          "batch",
          () => armed,
          async () => {
            expect(await a.reindex()).toBe("completed");
          },
        ),
      );
      // Its tables are set up in a batch too.
      await late.import(FIRST);
      armed = true;
      await late[write](SECOND);
      expect(withoutVector()).toEqual([SECOND]);
      expect(await a.status()).toBe("partial");
    },
  );

  it.each([undefined, OTHER_MODEL])(
    "does not become ready when a write with model %s is noted meanwhile",
    async (model) => {
      const a = await newInstance();
      await a.import(FIRST);
      await a.reindex();
      const during = beforeNext(
        "prepare",
        (sql) => String(sql).includes("JOIN chunks"),
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          await noteWrite(env, WORLD, model);
        },
      );
      expect(await becomeReady(during, WORLD)).toBe(false);
      expect(await a.status()).toBe("partial");
      expect(await becomeReady(env, WORLD)).toBe(true);
    },
  );
});

describe("a write with vectors of a model the world had before", () => {
  it("makes a ready world partial", async () => {
    await setWorldState(env, WORLD_A, "ready", MODEL);
    await noteWrite(env, WORLD, MODEL);
    expect((await getWorldState(env, WORLD_A))?.state).toBe("ready");
    await noteWrite(env, WORLD, OTHER_MODEL);
    expect((await getWorldState(env, WORLD_A))?.state).toBe("partial");
  });

  it("stops a reindex that has read the facts already", async () => {
    const a = await newInstance();
    await a.import(FIRST);
    whileEmbedding(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await noteWrite(env, WORLD, OTHER_MODEL);
    });
    await setWorldState(env, WORLD_A, "stale", MODEL);
    expect(await a.reindex()).toBe("in_progress");
    expect(await a.status()).toBe("stale");
    expect(await a.reindex()).toBe("completed");
    expect(await a.status()).toBe("ready");
  });
});

describe("a world without a model", () => {
  it("costs no read of a key or a state, and one statement per write", async () => {
    db.raw.exec("UPDATE worlds SET embedding_model = 'none'");
    const a = await newInstance();
    await a.import(FIRST);
    await a.search();
    const prepare = vi.spyOn(db, "prepare");
    const asked = () =>
      prepare.mock.calls
        .map(([sql]) => sql.trim())
        .filter((sql) => /embedding_(state|credentials)/.test(sql))
        .filter((sql) => !sql.startsWith("SELECT w.world_id"));
    await a.search();
    expect(asked()).toEqual([]);
    await a.import(SECOND);
    expect(asked()).toEqual([
      expect.stringMatching(/^UPDATE world_embedding_state/),
    ]);
  });
});
