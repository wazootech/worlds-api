import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { useConnector } from "./helpers/connector";
import { newId } from "./helpers/signed-client";

const c = useConnector();
const SECRET = "Ada lives in Turin";

it("logs nothing, whether a request works or fails", async () => {
  const args = [SECRET];
  await c.write([
    { sql: "CREATE TABLE facts (text TEXT UNIQUE)" },
    { sql: "INSERT INTO facts VALUES (?)", args },
  ]);
  const answers = [
    await c.write([{ sql: "INSERT INTO facts VALUES (?)", args }]),
    await c.write([{ sql: "SELECT nonsense(?)", args }]),
    await c.send("POST", "/v1/write", SECRET),
    await c.send("PUT", `/v1/transfers/${newId()}/99999`, SECRET),
    await c.send("POST", "/v1/vectors/upsert", JSON.stringify({ SECRET })),
    await c.send("POST", "/v1/write", SECRET, { keyId: "none" }),
    await c.send("GET", "/v1/missing"),
  ];
  for (const { text } of answers) expect(text).not.toContain(SECRET);
  expect(answers.map(({ code }) => code)).not.toContain("INTERNAL");
  expect(c.server.getLogs()).toEqual([]);
});

it("says that no index is connected", async () => {
  const answer = await c.send("POST", "/v1/vectors/get", '{"ids":[]}');
  expect([answer.status, answer.code]).toEqual([501, "NO_VECTOR_INDEX"]);
});

it("has no code that sends requests or writes logs", () => {
  const folder = resolve(__dirname, "../src");
  for (const name of readdirSync(folder)) {
    const code = readFileSync(resolve(folder, name), "utf8");
    expect(code, name).not.toMatch(/(?<!async )\bfetch\(|connect\(|console\./);
    // Everything it uses is in this folder, except its own version.
    const imports = [...code.matchAll(/from "(.*)"/g)].map(([, from]) => from);
    expect(
      imports.filter((from) => !/^\.\/|^\.\.\/package\.json$/.test(from)),
      name,
    ).toEqual([]);
  }
});
