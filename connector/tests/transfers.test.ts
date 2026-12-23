import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { useConnector } from "./helpers/connector";
import { newId, sha256, type Signing } from "./helpers/signed-client";

const HOUR = 3_600_000;
const c = useConnector();

/** Pieces of 100 facts each, with numbers that go on from piece to piece. */
const pieces = [0, 1, 2].map((piece) =>
  JSON.stringify(
    Array.from({ length: 100 }, (_, i) => [piece * 100 + i, `Zoë "${i}" 🦘`]),
  ),
);
const put = (
  id: string,
  number: number,
  body = pieces[number],
  signing?: Partial<Signing>,
) => c.send("PUT", `/v1/transfers/${id}/${number}`, body, signing);

const commit = (id: string, count = 3, signing?: Partial<Signing>) => {
  const sql = `INSERT INTO facts (n, text) SELECT value->>0, value->>1
    FROM wazoo_pieces, json_each(body) WHERE transfer = ? AND number = ?`;
  const statements = Array.from({ length: count }, (_, number) => ({
    sql,
    args: [id, number],
  }));
  return c.write(statements, signing, { id, pieces: count });
};
const facts = async () =>
  (
    await c.rows("SELECT count(*) AS n, min(n) AS a, max(n) AS z FROM facts")
  )[0];
const kept = (id: string) =>
  c.rows("SELECT number FROM wazoo_pieces WHERE transfer = ?", id);
const NOTHING = { n: 0, a: null, z: null };

beforeAll(async () => {
  await c.write([
    { sql: "CREATE TABLE facts (n INTEGER PRIMARY KEY, text TEXT NOT NULL)" },
  ]);
});
beforeEach(async () => {
  await c.write([{ sql: "DELETE FROM facts" }]);
});

describe("an import in pieces", () => {
  it("arrives complete, in any order and with repeats", async () => {
    const id = newId();
    const answers = await Promise.all([put(id, 2), put(id, 0), put(id, 1)]);
    answers.push(await put(id, 0));
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
    expect((await commit(id)).status).toBe(200);
    expect(await facts()).toEqual({ n: 300, a: 0, z: 299 });
    const [row] = await c.rows("SELECT text FROM facts WHERE n = 207");
    expect(row.text).toBe('Zoë "7" 🦘');
    expect(await kept(id)).toEqual([]);
  });

  it.each([0, 1, 2])("changes nothing without piece %i", async (missing) => {
    const id = newId();
    for (const number of [0, 1, 2])
      if (number !== missing) await put(id, number);
    const answer = await commit(id);
    expect([answer.status, answer.code]).toEqual([409, "TRANSFER_INCOMPLETE"]);
    expect(await facts()).toEqual(NOTHING);
    // It goes on where it stopped.
    expect(await kept(id)).toHaveLength(2);
    await put(id, missing);
    expect((await commit(id)).status).toBe(200);
    expect(await facts()).toMatchObject({ n: 300 });
  });

  it("changes nothing when a later piece can't be stored", async () => {
    const id = newId();
    await put(id, 0);
    await put(id, 1);
    await put(id, 2, JSON.stringify([[900, null]]));
    expect((await commit(id)).code).toBe("DATABASE_ERROR");
    expect(await facts()).toEqual(NOTHING);
    expect(await kept(id)).toHaveLength(3);
  });

  it("doesn't store a corrupted piece", async () => {
    const id = newId();
    const checksum = sha256(pieces[0]);
    const answer = await put(id, 0, pieces[1], { checksum });
    expect(answer.code).toBe("CHECKSUM_MISMATCH");
    expect(await kept(id)).toEqual([]);
  });

  it("never replaces a piece by another one", async () => {
    const id = newId();
    await put(id, 0);
    const answer = await put(id, 0, pieces[1]);
    expect([answer.status, answer.code]).toEqual([409, "PIECE_CONFLICT"]);
    await commit(id, 1);
    expect(await facts()).toEqual({ n: 100, a: 0, z: 99 });
  });

  it("is committed once when the answer was lost", async () => {
    const id = newId();
    const request = { id: newId() };
    for (const number of [0, 1, 2]) await put(id, number);
    expect((await commit(id, 3, request)).status).toBe(200);
    // The pieces are gone, but the caller must learn that it had worked.
    expect((await commit(id, 3, request)).code).toBe("ALREADY_APPLIED");
    expect(await facts()).toMatchObject({ n: 300 });
  });

  it("doesn't mix two transfers", async () => {
    const [one, two] = [newId(), newId()];
    await Promise.all([put(one, 0), put(two, 1), put(two, 2)]);
    expect((await commit(one)).code).toBe("TRANSFER_INCOMPLETE");
    expect((await commit(two)).code).toBe("TRANSFER_INCOMPLETE");
    expect(await facts()).toEqual(NOTHING);
  });
});

describe("an abandoned transfer", () => {
  const store = (id: string) =>
    c.write([
      {
        sql: "INSERT INTO wazoo_pieces VALUES (?, 0, 'x', '[]')",
        args: [id],
      },
    ]);

  it("is deleted after an hour, by a status request", async () => {
    // Stored just before it expires, so that only the later request deletes it.
    const id = newId(-HOUR + 1500);
    const fresh = newId();
    await put(fresh, 0);
    await store(id);
    expect(await kept(id)).toHaveLength(1);
    await new Promise((done) => setTimeout(done, 1600));
    await c.send("GET", "/v1/status");
    expect(await kept(id)).toEqual([]);
    expect(await kept(fresh)).toHaveLength(1);
  });

  it("that was committed before it expired still says so", async () => {
    const id = newId(-HOUR + 1500);
    const request = { id: newId() };
    await put(id, 0);
    expect((await commit(id, 1, request)).status).toBe(200);
    await new Promise((done) => setTimeout(done, 1600));
    expect((await commit(id, 1, request)).code).toBe("ALREADY_APPLIED");
  });

  it("can't be continued or committed", async () => {
    const id = newId(-HOUR - 1000);
    expect((await put(id, 0)).code).toBe("TRANSFER_INCOMPLETE");
    expect((await commit(id, 1)).code).toBe("TRANSFER_INCOMPLETE");
  });

  it("can't get an ID that would last longer", async () => {
    expect((await put(newId(HOUR), 0)).code).toBe("TRANSFER_INCOMPLETE");
    expect((await put("mine", 0)).code).toBe("INVALID_REQUEST");
  });
});
