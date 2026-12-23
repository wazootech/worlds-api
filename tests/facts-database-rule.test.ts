import { Linter } from "eslint";
import { expect, it } from "vitest";
// @ts-expect-error a plain JavaScript module of the lint configuration
import rule from "../eslint-rules/facts-database.mjs";

const problems = (code: string) =>
  new Linter().verify(code, {
    plugins: { worlds: { rules: { "facts-database": rule } } },
    rules: { "worlds/facts-database": "error" },
  }).length;

it.each([
  'env.DB.prepare("SELECT s FROM quads")',
  'query(getDb(env), "DELETE FROM chunks WHERE world_id = ?", [id])',
  "const db = getDb(env); const sql = `SELECT 1 FROM quads q`; queryOne(db, sql)",
  'const f = () => { const db = env.DB; return () => execute(db, "UPDATE quads SET s = 1") }',
])("reports facts read or written in our database: %s", (code) => {
  expect(problems(code)).toBe(1);
});

it.each([
  'const { db } = factStore(env, world); query(db, "SELECT s FROM quads")',
  'factStore(env, world).db.prepare("DELETE FROM chunks")',
  'query(getDb(env), "SELECT * FROM worlds JOIN world_provenance")',
])("accepts %s", (code) => {
  expect(problems(code)).toBe(0);
});
