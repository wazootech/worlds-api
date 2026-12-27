import { beforeAll, expect, it, vi } from "vitest";
import { ConnectorClient } from "@/lib/connector/client";
import { connectorDatabase } from "@/lib/connector/database";
import { Pieces } from "@/lib/connector/pieces";
import { CONNECTION, useConnectorNetwork } from "./helpers/connector-network";

vi.setConfig({ testTimeout: 60_000 });
const network = useConnectorNetwork();
const db = connectorDatabase(
  new ConnectorClient(async () => network.access, CONNECTION),
);

const ENGLISH = "Otters by the water. ";
const QUOTE = `’${"Otters by the water. ".repeat(40)}`;
const JAPANESE = "カワウソは水辺にいる。";
const OTTER = "🦦";
const fill = (text: string, length: number) =>
  text.repeat(Math.ceil(length / text.length)).slice(0, length);
const bytes = (text: string) => Buffer.byteLength(text);

beforeAll(async () => {
  await db.prepare("CREATE TABLE texts (id TEXT, body TEXT)").run();
});

it.each([
  ["many rows of English text", ENGLISH, 400, 800],
  ["many rows of Japanese text", JAPANESE, 400, 800],
  ["many rows with one curly quote each", QUOTE, 400, 800],
  ["a long row with a few curly quotes", QUOTE, 1, 90_000],
  ["rows longer than a piece", ENGLISH, 2, 300_000],
  ["Japanese rows longer than a piece", JAPANESE, 2, 50_000],
  ["a few Japanese rows", JAPANESE, 6, 15_000],
])("stores %s in small requests", async (_, text, count, length) => {
  // An imitation of Workers Free: the real limit is of CPU time.
  network.fault = async (send, request) => {
    const body = await request.clone().text();
    const most = bytes(body) === body.length ? 125_000 : 62_500;
    return bytes(body) > most
      ? new Response("error code: 1102", { status: 503 })
      : send();
  };
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `${i}`,
    body: `${i} ${fill(text, length)}`,
  }));
  await db.batch([
    db.prepare("DELETE FROM texts"),
    ...rows.map(({ id, body }) =>
      db.prepare("INSERT INTO texts (id, body) VALUES (?, ?)").bind(id, body),
    ),
  ]);
  const { results } = await network.database
    .prepare("SELECT id, body FROM texts ORDER BY rowid")
    .all();
  expect(results).toEqual(rows);
});

it("sends English text of 90,000 characters in one request", async () => {
  await db
    .prepare("INSERT INTO texts (id, body) VALUES ('long', ?)")
    .bind(fill(ENGLISH, 90_000))
    .run();
  expect(network.sent).toEqual(["POST /v1/write"]);
});

it("sends no more pieces after one has failed", async () => {
  // The others wait for the failure, so none of them ends before it.
  let fail = () => {};
  const failed = new Promise<void>((resolve) => (fail = resolve));
  network.fault = async (send, request) => {
    if (!request.url.endsWith("/0")) return failed.then(send);
    setTimeout(fail, 100);
    // The daily limit of the account. The driver does not try again.
    return new Response("error code: 1027", { status: 429 });
  };
  const write = db
    .prepare("INSERT INTO texts (id, body) VALUES ('long', ?)")
    .bind(fill(ENGLISH, 2_500_000))
    .run();
  await expect(write).rejects.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(network.sent.length).toBe(6);
});

it("fills the pieces, and cuts no character in half", () => {
  const pieces = new Pieces();
  const [, , last] = pieces.addText(fill(ENGLISH, 250_000));
  expect(pieces.bodies.map((body) => body.length)).toEqual([125_000, 125_000]);
  const text = `x${fill(OTTER, 50_000)}`;
  const [, first] = pieces.addText(text);
  expect(first).toBe(last + 1);
  const cut = pieces.bodies.slice(first);
  expect(cut.length).toBe(2);
  expect(cut.every((body) => !/\p{Surrogate}/u.test(body))).toBe(true);
  expect(cut.join("")).toBe(text);
});
