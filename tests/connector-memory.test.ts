import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConnectorClient } from "@/lib/connector/client";
import { connectorDatabase } from "@/lib/connector/database";
import { Reading, reserveQuery, withinRequest } from "@/lib/connector/memory";
import { sizeOf } from "@/lib/connector/size";
import { createKeyPair, openSigningKey } from "@/lib/connections/keys";
import { currentKek } from "@/lib/embeddings/envelope";
import type { Env } from "@/env";

const env = {
  EMBEDDING_KEK_V1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
} as Env;
const place = { namespace: "ns", connection_id: "c", key_id: "k" };
let access: ConstructorParameters<typeof ConnectorClient>[0];

beforeAll(async () => {
  const kek = await currentKek(env, "connection");
  const key = await createKeyPair(kek!, place);
  const { signing } = (await openSigningKey(env, place, key))!;
  access = async () => ({ address: "https://w.a.workers.dev", signing });
});
afterEach(() => vi.unstubAllGlobals());

const COLUMNS = ["a", "b", "c", "d"];
const QUERY = `SELECT ${COLUMNS.join(", ")} FROM quads`;

/** A database of someone who answers what they like, for a long result. */
function databaseOf(storage: string) {
  const client = new ConnectorClient(access, storage);
  return connectorDatabase(client).prepare(QUERY);
}

/** Answers the first look with 101 rows, and then with `text`. */
function answer(text: string, pages = 0) {
  const row = Object.fromEntries(COLUMNS.map((name) => [name, 1]));
  const result = (results: object[]) => ({ results, meta: {} });
  const headers = { "X-Wazoo-Connector": "1" };
  const fetch = vi.fn(async (url: string, { body }: RequestInit) => {
    if (String(body).includes("LIMIT 101")) {
      const id = /sto_\w+/.exec(String(body))?.[0] ?? current;
      const rows = Array.from({ length: 101 }, () => row);
      const results = [result([{ id }]), result(rows)];
      return new Response(JSON.stringify({ results }), { headers });
    }
    if (pages && String(body).includes("count(*)")) {
      const results = [result([{ id: current }]), result([{ n: pages }])];
      return new Response(JSON.stringify({ results }), { headers });
    }
    if (pages && url.endsWith("/v1/write")) {
      const results = [result([{ id: current }]), result([])];
      return new Response(JSON.stringify({ results }), { headers });
    }
    // Says that the rows are too long for one text.
    if (pages && !String(body).includes("SELECT body")) {
      return new Response("-", { headers });
    }
    return new Response(text, { headers });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
let current = "sto_a";

const list = (item: string, bytes: number) =>
  `[${Array(Math.floor(bytes / (item.length + 1)))
    .fill(item)
    .join(",")}]`;

describe("an answer that takes much more memory than its length", () => {
  it.each([
    ["empty rows", "[]"],
    ["rows that are too short", "[1]"],
    ["rows that are too long", "[1,2,3,4,5]"],
    ["rows with lists in them", "[[],[],[],[]]"],
  ])("is refused with %s", async (_, row) => {
    for (const bytes of [50, 190_000]) {
      answer(list(row, bytes));
      const read = databaseOf(current).all();
      await expect(read).rejects.toMatchObject({ reason: "unreachable" });
    }
  });

  it("is refused when its pages are larger than they should be", async () => {
    const row = JSON.stringify([1, 2, 3, `t${"x".repeat(2_500_000)}`]);
    const fetch = answer(`[${row}]`, 20);
    const read = databaseOf(current).all();
    await expect(read).rejects.toMatchObject({ reason: "tooLarge" });
    const pages = fetch.mock.calls.filter(([, { body }]) =>
      String(body).includes("SELECT body"),
    );
    expect(pages.length).toBeGreaterThan(3);
    expect(pages.length).toBeLessThan(12);
  });

  it("isn't even parsed when it has too many values", () => {
    const parse = vi.spyOn(JSON, "parse");
    const text = list("[]", 3_000_000);
    const reading = new Reading("sto_x");
    expect(() => reading.add(sizeOf(text, true).all)).toThrow(
      "ANSWER_TOO_LARGE",
    );
    expect(parse).not.toHaveBeenCalled();
  });
});

describe("the memory of an isolate", () => {
  const rows = (bytes: number) =>
    list(JSON.stringify([1, 2, 3, `t${"x".repeat(200)}`]), bytes);

  /** Requests of one user that hold `count` large results. */
  async function hold(storage: string, count: number) {
    let finish = () => {};
    const end = new Promise<void>((resolve) => (finish = resolve));
    const held = Array.from({ length: count }, () =>
      withinRequest(async () => {
        const outcome = await databaseOf(storage)
          .all()
          .then(
            () => "read",
            ({ reason }) => String(reason),
          );
        outcomes.push(outcome);
        await end;
      }),
    );
    const outcomes: string[] = [];
    await vi.waitFor(() => expect(outcomes).toHaveLength(count), 20_000);
    return { outcomes, finish: () => (finish(), Promise.all(held)) };
  }

  /** Whether nothing takes any memory now. */
  function hasRoom() {
    const reading = new Reading("sto_a");
    try {
      reading.add(32_000_000);
      return true;
    } catch {
      return false;
    } finally {
      reading.close(false);
    }
  }

  const count = ({ outcomes }: { outcomes: string[] }, outcome: string) =>
    outcomes.filter((other) => other === outcome).length;

  it("is shared, and one user can't take all of it", async () => {
    answer(rows(190_000));
    const greedy = await hold((current = "sto_greedy"), 160);
    expect(count(greedy, "read")).toBeGreaterThan(5);
    expect(count(greedy, "read") + count(greedy, "busy")).toBe(160);
    expect(count(greedy, "busy")).toBeGreaterThan(0);

    // Others have room for large results, even next to several such users.
    const second = await hold((current = "sto_greedy2"), 160);
    const other = await hold((current = "sto_other"), 2);
    expect(count(other, "read")).toBe(2);

    // When requests end, there is room again.
    for (const { finish } of [greedy, second, other]) await finish();
    const again = await hold((current = "sto_greedy"), 5);
    expect(count(again, "read")).toBe(5);
    await again.finish();
  }, 60_000);

  it("counts small results too, without an end", async () => {
    answer(rows(90_000));
    const many = await hold((current = "sto_greedy"), 300);
    expect(count(many, "busy")).toBeGreaterThan(0);
    await many.finish();
  }, 60_000);

  it("is given back after a failure, and after a request has ended", () => {
    const failed = new Reading("sto_a");
    failed.add(30_000_000);
    failed.close(false);
    expect(hasRoom()).toBe(true);
  });

  it("lets a stream go on after its request", async () => {
    let read = () => {};
    await withinRequest(async () => {
      // Made within the request, and used after it, as a stream does.
      const { AsyncResource } = await import("node:async_hooks");
      read = AsyncResource.bind(() => {
        for (let page = 0; page < 10; page++) {
          const reading = new Reading("sto_stream");
          reading.add(30_000_000);
          reading.close(true);
        }
      });
    });
    read();
    expect(hasRoom()).toBe(true);
  });

  it("counts all results of a request, since the engine keeps them", async () => {
    answer(rows(190_000));
    current = "sto_join";
    const read = { count: 0 };
    const join = withinRequest(async () => {
      for (; read.count < 200; read.count++) await databaseOf(current).all();
    });
    // It never fits, so another try would not help.
    await expect(join).rejects.toMatchObject({ reason: "tooLarge" });
    // About 0.4 MB each: the text once, and its values.
    expect(read.count).toBeGreaterThan(50);
    expect(read.count).toBeLessThan(100);
    expect(hasRoom()).toBe(true);
  }, 60_000);

  it("isn't blocked for long by a reservation that gets nothing", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const slow = Array.from({ length: 5 }, (_, i) => {
      const reading = new Reading(`sto_slow${i}`);
      reading.reserve(64_000_000 / 2 ** (i + 1));
      return reading;
    });
    expect(hasRoom()).toBe(false);
    vi.advanceTimersByTime(5_001);
    expect(hasRoom()).toBe(true);
    // One that goes on later still can, as long as there is room.
    expect(() => slow[0].add(20_000_000)).not.toThrow();
    expect(() => slow[1].add(16_000_000)).not.toThrow();
    expect(() => slow[2].add(16_000_000)).toThrow("BUSY");
    for (const reading of slow) reading.close(false);
    expect(hasRoom()).toBe(true);
    vi.useRealTimers();
  });

  it("is reserved for a long result, and survives a second try", () => {
    const long = new Reading("sto_long");
    long.reserve(20_000_000);
    expect(() => new Reading("sto_long").reserve(20_000_000)).toThrow("BUSY");
    for (let tries = 0; tries < 3; tries++) {
      long.add(15_000_000);
      long.remove(15_000_000);
    }
    long.close(false);
    expect(() => long.add(1)).toThrow("ANSWER_TOO_LARGE");
    expect(hasRoom()).toBe(true);
  });
});

describe("the room of a SPARQL request", () => {
  const read = (storage: string, bytes: number) => {
    const reading = new Reading(storage);
    reading.add(bytes);
    reading.close(true);
  };

  it("includes the results that it reads", async () => {
    const others = new Reading("sto_others");
    others.add(20_000_000);
    await withinRequest(async () => {
      const giveBack = reserveQuery("sto_a", 30_000_000, 1_000)!;
      // Next to the others, 22 MB would be the most without it.
      read("sto_a", 29_000_000);
      expect(reserveQuery("sto_b", 14_000_001, 1_000)).toBeUndefined();
      const second = reserveQuery("sto_b", 14_000_000, 1_000);
      expect(second).toBeDefined();
      second!();
      expect(() => read("sto_a", 3_000_001)).toThrow("ANSWER_TOO_LARGE");
      giveBack();
      // What was read still counts until the request ends.
      expect(reserveQuery("sto_b", 16_000_000, 1_000)).toBeUndefined();
    });
    others.close(false);
    const all = reserveQuery("sto_b", 64_000_000, 1_000);
    expect(all).toBeDefined();
    all!();
  });

  it("leaves room for other requests, and all of it has a limit", () => {
    const queries = ["sto_a", "sto_b"].map((storage) =>
      reserveQuery(storage, 20_000_000, 1_000)!,
    );
    // Each request takes half of what is free, on whichever account it is.
    const sizes = { sto_a: 12_000_000, sto_b: 6_000_000, sto_c: 3_000_000 };
    const others = Object.entries(sizes).map(([storage, bytes]) => {
      const reading = new Reading(storage);
      expect(() => reading.add(bytes + 1)).toThrow("BUSY");
      reading.add(bytes);
      return reading;
    });
    expect(reserveQuery("sto_d", 3_000_001, 1_000)).toBeUndefined();
    for (const reading of others) reading.close(false);
    for (const giveBack of queries) giveBack();
  });

  it("stays taken when its request ends first", async () => {
    let giveBack: (() => void) | undefined;
    await withinRequest(async () => {
      giveBack = reserveQuery("sto_a", 40_000_000, 1_000);
    });
    expect(reserveQuery("sto_b", 40_000_000, 1_000)).toBeUndefined();
    giveBack!();
    const next = reserveQuery("sto_b", 40_000_000, 1_000);
    expect(next).toBeDefined();
    next!();
  });
});

describe("a write of a request that already holds much", () => {
  const write = () =>
    new ConnectorClient(access, "sto_w").call("POST", "/v1/write");
  const reply = JSON.stringify({ results: [{ text: "x".repeat(200_000) }] });
  const full = () => {
    const reading = new Reading("sto_w");
    reading.add(31_900_000);
    reading.close(true);
  };

  it("isn't sent when its answer would not fit", async () => {
    const fetch = answer(reply);
    const run = withinRequest(async () => {
      full();
      await write();
    });
    await expect(run).rejects.toMatchObject({ code: "ANSWER_TOO_LARGE" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("is still unknown when an earlier try was lost", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const fetch = vi.fn(async () => {
      full();
      throw new TypeError("lost");
    });
    vi.stubGlobal("fetch", fetch);
    const run = expect(withinRequest(write)).rejects.toMatchObject({
      code: "UNKNOWN",
    });
    await vi.runAllTimersAsync();
    await run;
    vi.useRealTimers();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("works with room for its answer", async () => {
    answer(reply);
    await expect(withinRequest(write)).resolves.toBe(reply);
  });
});
