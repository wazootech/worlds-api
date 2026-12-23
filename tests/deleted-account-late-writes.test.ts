import { beforeEach, expect, it, vi } from "vitest";
import type { Env } from "@/env";
import { flushWriteUsage } from "@/lib/write-budget";
import { addPending } from "@/lib/write-budget/state";
import {
  db,
  http,
  makeEnv,
  SECRET_KEY,
  useCleanupHarness,
} from "./helpers/byok-cleanup-harness";
import { envWith } from "./helpers/overlap";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

const read = (sql: string) => db.raw.prepare(sql).all();
const send = (env: Env, method: string, path: string, body?: object) =>
  http(env, "admin-key", path, { method, body: JSON.stringify(body) });
const deleteAccount = async () =>
  send(makeEnv(), "POST", "/admin/namespaces/ns-1/delete");
const saveKey = (env: Env) =>
  send(env, "PUT", "/namespaces/ns-1/embedding-providers/openai", {
    apiKey: SECRET_KEY,
  });

beforeEach(() => {
  for (const table of ["namespace_write_budget", "namespace_write_usage"]) {
    db.raw.exec(`DELETE FROM ${table}`);
  }
});

it("saves no provider key for an account deleted just before", async () => {
  db.raw.exec("DELETE FROM embedding_credentials");
  const sql = "INSERT INTO embedding_credentials";
  const { env, ran } = envWith(sql, deleteAccount);
  const response = await saveKey(env);
  expect(ran()).toBe(true);
  expect(read("SELECT * FROM embedding_credentials")).toEqual([]);
  expect(response.status).toBe(403);
});

it("does not bring back an erased provider key with a new one", async () => {
  expect((await saveKey(makeEnv())).status).toBe(200);
  const sql = "SET ciphertext = ?, iv = ?, kek_version = ?, fingerprint";
  const { env, ran } = envWith(sql, deleteAccount);
  const response = await saveKey(env);
  expect(ran()).toBe(true);
  expect(
    read("SELECT status, ciphertext, last4 FROM embedding_credentials"),
  ).toEqual([{ status: "revoked", ciphertext: null, last4: "" }]);
  expect(response.status).toBe(403);
});

it("creates no API key for an account deleted just before", async () => {
  db.raw.exec("DELETE FROM api_keys");
  const { env, ran } = envWith("INSERT INTO api_keys", deleteAccount);
  const body = { namespace: "ns-1", name: "Quokka Ltd" };
  const response = await send(env, "POST", "/api-keys", body);
  expect(ran()).toBe(true);
  expect(read("SELECT * FROM api_keys")).toEqual([]);
  expect(response.status).toBe(403);
  body.namespace = "ns-2";
  expect((await send(env, "POST", "/api-keys", body)).status).toBe(201);
});

it("keeps no budget or row count of an account deleted just before", async () => {
  const budget = envWith("INSERT INTO namespace_write_budget", deleteAccount);
  const path = "/admin/namespaces/ns-1/write-budget";
  await send(budget.env, "PUT", path, { dailyRows: 5 });
  expect(budget.ran()).toBe(true);
  addPending("ns-1", 3);
  addPending("ns-2", 4);
  await flushWriteUsage(makeEnv());
  expect(read("SELECT namespace FROM namespace_write_budget")).toEqual([]);
  expect(
    read("SELECT namespace, rows_written FROM namespace_write_usage"),
  ).toEqual([{ namespace: "ns-2", rows_written: 4 }]);
});
