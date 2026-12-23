import { beforeAll, describe, expect, it } from "vitest";
import { write } from "../src/database";
import type { Env } from "../src/env";
import { useConnector } from "./helpers/connector";
import { newId, newKey, sha256, type Signing } from "./helpers/signed-client";

const MINUTE = 60_000;
const c = useConnector();
const add = { sql: "INSERT INTO log (n) VALUES (1)" };
const count = async () =>
  Number((await c.rows("SELECT count(*) AS n FROM log"))[0].n);

beforeAll(async () => {
  const answer = await c.write([{ sql: "CREATE TABLE log (n INTEGER)" }]);
  expect(answer.text).toContain("results");
});

describe("a request that isn't ours", () => {
  const body = JSON.stringify({ statements: [add] });

  it.each<[string, Partial<Signing>]>([
    ["signed with another key", { key: newKey().privateKey }],
    ["of an unknown key ID", { keyId: "k9" }],
    ["of a key ID that every object has", { keyId: "constructor" }],
    ["signed with the key of another ID", { keyId: "k2" }],
    ["signed for another host", { host: "other.example.workers.dev" }],
    ["signed for another path", { path: "/v1/read" }],
    ["signed for another method", { method: "PUT" }],
    ["with a changed ID", { headers: { "x-wazoo-request": newId() } }],
    ["with a changed checksum", { headers: { "x-wazoo-body": sha256("") } }],
    ["without a signature", { headers: { "x-wazoo-signature": "" } }],
    ["with an ID without a time", { id: "00112233445566778899aabbccddeeff" }],
  ])("is refused: %s", async (_name, signing) => {
    const answer = await c.send("POST", "/v1/write", body, signing);
    expect([answer.status, answer.code]).toEqual([401, "UNAUTHORIZED"]);
    expect(await count()).toBe(0);
  });

  it("is refused with a query string, which isn't signed", async () => {
    const path = "/v1/status";
    const answer = await c.send("GET", `${path}?a=1`, undefined, { path });
    expect(answer.status).toBe(401);
  });

  it("learns nothing about which addresses exist", async () => {
    const host = "https://x.example.workers.dev";
    const none = await c.server.fetch(`${host}/nothing`);
    const status = await c.server.fetch(`${host}/v1/status`);
    expect([none.status, status.status]).toEqual([401, 401]);
    expect(await none.text()).toBe(await status.text());
  });
});

describe("a body", () => {
  it("that was changed on the way does nothing", async () => {
    const body = JSON.stringify({ statements: [add] });
    const checksum = sha256("something else");
    const answer = await c.send("POST", "/v1/write", body, { checksum });
    expect([answer.status, answer.code]).toEqual([422, "CHECKSUM_MISMATCH"]);
    expect(await count()).toBe(0);
  });

  it("that is too large is refused", async () => {
    const answer = await c.send("POST", "/v1/write", "x".repeat(1_000_001));
    expect([answer.status, answer.code]).toEqual([413, "TOO_LARGE"]);
  });
});

describe("time and replays", () => {
  it.each([-6 * MINUTE, 6 * MINUTE])("refuses an ID %i ms off", async (ms) => {
    const before = await count();
    const answer = await c.write([add], { id: newId(ms) });
    expect([answer.status, answer.code]).toEqual([401, "REQUEST_EXPIRED"]);
    const now = Number(answer.json.error?.now);
    expect(Math.abs(now - Date.now())).toBeLessThan(MINUTE);
    expect(await count()).toBe(before);
  });

  it.each([-4 * MINUTE, 0, 4 * MINUTE])(
    "does a write once, with an ID %i ms off",
    async (ms) => {
      const before = await count();
      const id = newId(ms);
      expect((await c.write([add], { id })).status).toBe(200);
      // Another write cleans up in between.
      await c.write([{ sql: "UPDATE log SET n = 2" }]);
      const again = await c.write([add], { id });
      expect([again.status, again.code]).toEqual([409, "ALREADY_APPLIED"]);
      expect(await count()).toBe(before + 1);
    },
  );

  it("does a write once when it is sent five times at once", async () => {
    const before = await count();
    const id = newId();
    const answers = await Promise.all(
      Array.from({ length: 5 }, () => c.write([add], { id })),
    );
    const statuses = answers.map(({ status }) => status).sort();
    expect(statuses).toEqual([200, 409, 409, 409, 409]);
    expect(await count()).toBe(before + 1);
  });

  it("accepts the same ID again when the write failed", async () => {
    const before = await count();
    const id = newId();
    const failed = await c.write([add, { sql: "NONSENSE" }], { id });
    expect(failed.code).toBe("DATABASE_ERROR");
    expect(await count()).toBe(before);
    expect((await c.write([add], { id })).status).toBe(200);
  });

  const body = JSON.stringify({ statements: [add] });

  it("refuses a write whose body arrives after its ID expired", async () => {
    const before = await count();
    const id = newId(-5 * MINUTE + 1000);
    const answer = await c.sendSlowly("/v1/write", body, 1500, id);
    expect(answer).toEqual({ status: 401, code: "REQUEST_EXPIRED" });
    expect(await count()).toBe(before);
  });

  it("accepts a slow body while its ID is valid", async () => {
    const before = await count();
    const answer = await c.sendSlowly("/v1/write", body, 300, newId());
    expect(answer.status).toBe(200);
    expect(await count()).toBe(before + 1);
  });

  it("refuses a write that waited too long in the connector", async () => {
    // After the last look at the time: the database decides by its own clock.
    const { DB } = await c.server.getWorker<Env>().getEnv();
    const before = await count();
    const late = write(DB, newId(-5 * MINUTE - 100), { statements: [add] });
    await expect(late).rejects.toMatchObject({ code: "REQUEST_EXPIRED" });
    expect(await count()).toBe(before);
  });

  it("forgets IDs that are no longer valid", async () => {
    const id = newId(-7 * MINUTE);
    const sql = "INSERT INTO wazoo_requests (id) VALUES (?)";
    // The write that adds it cleans up last, so it is gone at once.
    expect((await c.write([{ sql, args: [id] }])).status).toBe(200);
    const find = "SELECT id FROM wazoo_requests WHERE id = ?";
    expect(await c.rows(find, id)).toEqual([]);
  });
});

it("accepts every key in KEYS, for a replacement without a break", async () => {
  const signing = { key: c.second.privateKey, keyId: "k2" };
  const answer = await c.send("GET", "/v1/status", undefined, signing);
  expect(answer.status).toBe(200);
  expect(answer.json).toMatchObject({ protocol: 1, vectors: false });
  expect(answer.json.databaseBytes).toBeGreaterThan(0);
});
