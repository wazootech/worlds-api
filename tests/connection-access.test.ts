import { beforeEach, expect, it, vi } from "vitest";
import type { Env } from "@/env";
import { connectorAccess } from "@/lib/connections/access";
import { connectionKek, createKeyPair } from "@/lib/connections/keys";
import { CONTROL_PLANE_DDL } from "@/lib/d1-schema";
import { createSqliteD1 } from "./helpers/sqlite-d1";

let db: ReturnType<typeof createSqliteD1>;
let env: Env;
/** Decides what happens to a statement before it runs. */
let before: (sql: string) => Promise<unknown> | undefined;
const secret = (letter: string) => btoa(letter.repeat(32));

beforeEach(async () => {
  db = createSqliteD1();
  before = () => undefined;
  const intercept = (sql: string, statement: any): any => ({
    bind: (...args: unknown[]) => intercept(sql, statement.bind(...args)),
    ...Object.fromEntries(
      ["all", "first", "run"].map((method) => [
        method,
        async () => {
          await before(sql);
          return statement[method]();
        },
      ]),
    ),
  });
  const DB = { prepare: (sql: string) => intercept(sql, db.prepare(sql)) };
  env = { DB, EMBEDDING_KEK_V1: secret("1") } as never as Env;
  for (const ddl of CONTROL_PLANE_DDL) await db.prepare(ddl).run();
  const place = { namespace: "ns", connection_id: "con_1", key_id: "k1" };
  const key = await createKeyPair((await connectionKek(env))!, place);
  db.raw.exec(
    `INSERT INTO connections (connection_id, namespace, cloudflare_account_id, name, storage_id)
     VALUES ('con_1', 'ns', 'a', 'n', 'sto_1')`,
  );
  await db
    .prepare(
      `INSERT INTO connection_keys VALUES ('con_1', 'k1', 'active', 'w', 'https://w.a.workers.dev', ?, ?, ?, ?, '')`,
    )
    .bind(key.public_key, key.ciphertext, key.iv, key.kek_version)
    .run();
});

it("never waits for a look-up that belongs to another request", async () => {
  const find = connectorAccess(env, "con_1");
  // Cloudflare cancelled the first request, so its query never ends.
  before = () => new Promise(() => {});
  void find(false);
  before = () => undefined;
  expect((await find(false)).address).toBe("https://w.a.workers.dev");
});

it("remembers what it found, until it must look again", async () => {
  const find = connectorAccess(env, "con_1");
  const looked = vi.fn(() => undefined);
  before = looked;
  await find(false);
  await find(false);
  expect(looked).toHaveBeenCalledTimes(1);
  await find(true);
  expect(looked).toHaveBeenCalledTimes(2);
});

it("works when the key can't be stored with the new secret yet", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  env.EMBEDDING_KEK_V2 = secret("2");
  before = (sql) =>
    sql.startsWith("UPDATE") ? Promise.reject(new Error("busy")) : undefined;
  const { signing } = await connectorAccess(env, "con_1")(false);
  expect(signing.id).toBe("k1");
});
