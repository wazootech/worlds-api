import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectorFailure } from "@/lib/connector/answer";
import { ConnectorClient } from "@/lib/connector/client";
import { asDatabaseError, connectorDatabase } from "@/lib/connector/database";
import { connectorProblem } from "@/lib/connections/errors";
import {
  databaseUnavailableResponse,
  WorldDatabaseUnavailableError,
} from "@/lib/fact-store/unavailable";
import { Hono } from "hono";

const LIMITS = [
  ["DAILY_LIMIT", /requests/, /00:00 UTC/],
  ["ROWS_READ_LIMIT", /rows read/, /00:00 UTC/],
  ["ROWS_WRITTEN_LIMIT", /rows written/, /00:00 UTC/],
  ["DATABASE_FULL", /database/, /[Dd]elete/],
  ["STORAGE_FULL", /databases/, /[Dd]elete/],
] as const;
type Limit = (typeof LIMITS)[number][0];

const keys = (await crypto.subtle.generateKey("Ed25519", true, [
  "sign",
  "verify",
])) as CryptoKeyPair;
const access = async () => ({
  address: "https://w.a.workers.dev",
  signing: { id: "k", key: keys.privateKey },
});
const headers = { "X-Wazoo-Connector": "1" };
const failed = (code: string, limit?: string) =>
  code === "DAILY_LIMIT"
    ? new Response("error code: 1027", { status: 429 })
    : Response.json(
        { error: { code, message: "secret words", limit } },
        { status: 503, headers },
      );

/** What users are told when the connector answers like this, in this order. */
async function told(sql: string, ...answers: Array<() => Response>) {
  const last = answers[answers.length - 1];
  const fetch = vi.fn(async () => (answers.shift() ?? last)());
  vi.stubGlobal("fetch", fetch);
  const db = connectorDatabase(new ConnectorClient(access, "sto_a"));
  const statement = db.prepare(sql);
  const run = sql.startsWith("SELECT") ? statement.first() : statement.run();
  const error: unknown = await run.catch((cause: unknown) => cause);
  if (!(error instanceof WorldDatabaseUnavailableError)) throw error;
  const app = new Hono().get("/", (c) => databaseUnavailableResponse(c, error));
  const response = await app.request("/");
  const body = (await response.json()) as {
    error: { message: string; retryable: boolean };
  };
  return { ...body.error, status: response.status, tries: fetch.mock.calls };
}
afterEach(() => vi.unstubAllGlobals());

describe.each(LIMITS)("%s", (code, which, help) => {
  const INSERT = "INSERT INTO quads VALUES (1)";

  it("is explained after a read and a write, without another try", async () => {
    for (const sql of ["SELECT 1", INSERT]) {
      const { tries, ...error } = await told(sql, () => failed(code));
      expect(error).toMatchObject({ status: 503, retryable: false });
      expect(error.message).toMatch(which);
      expect(error.message).toMatch(help);
      expect(error.message).not.toMatch(/did not say|sign|secret/);
      expect(tries).toHaveLength(1);
    }
  });

  it("is explained when the result of a write is unknown", async () => {
    const lost = () => new Response("", { status: 502 });
    // An earlier try had no answer and can still land, or the look failed.
    const cases = [[lost, () => failed(code)]];
    if (code !== "DAILY_LIMIT") cases.push([() => failed("UNKNOWN", code)]);
    for (const answers of cases) {
      const count = answers.length;
      const { tries, ...error } = await told(INSERT, ...answers);
      expect(error).toMatchObject({ status: 503, retryable: false });
      expect(error.message).toMatch(which);
      expect(error.message).toMatch(/did not say/);
      expect(tries).toHaveLength(count);
    }
  });

  it("has its own code in the setup, and never asks for a sign-in", () => {
    for (const failure of [
      new ConnectorFailure(code),
      new ConnectorFailure("UNKNOWN", undefined, { limit: code as Limit }),
    ]) {
      const problem = connectorProblem(failure);
      expect(problem).toMatchObject({ code, status: 502, retryable: false });
      expect(problem.message).toMatch(help);
      expect(problem.message).not.toMatch(/sign/);
    }
  });
});

it("ignores a limit that the connector makes up", async () => {
  const { message } = await told("INSERT INTO quads VALUES (1)", () =>
    failed("ROWS_LIMIT"),
  );
  expect(message).toMatch(/did not (say|answer)/);
  const error = asDatabaseError(
    new ConnectorFailure("UNKNOWN"),
  ) as WorldDatabaseUnavailableError;
  expect(error.message).not.toMatch(/limit/);
}, 30_000);

it("says how long a deleted or emptied database can be brought back", () => {
  const { message } = new WorldDatabaseUnavailableError("lost");
  expect(message).toMatch(/deleted .*7 days/);
  expect(message).toMatch(/Time Travel/);
});
