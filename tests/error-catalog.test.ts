import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONNECTION_ERRORS } from "@/lib/connections/error-list";
import { ERROR_CATALOG, ERROR_CODES } from "@/lib/error-catalog";
import { ErrorResponseSchema } from "@/lib/schemas";

/** Only the setup endpoints of connections return these. */
const SETUP_CODES = CONNECTION_ERRORS.map(({ code }) => code);

const sourceDir = new URL("../src/", import.meta.url);

describe("Worlds API error contract", () => {
  it("registers every error code used by the API", () => {
    const used = new Set<string>();
    for (const path of readdirSync(sourceDir, {
      encoding: "utf8",
      recursive: true,
    })) {
      if (!path.endsWith(".ts")) continue;
      const source = readFileSync(new URL(path, sourceDir), "utf8");
      for (const match of source.matchAll(
        /\bcode:\s*["']([A-Z][A-Z0-9_]+)["']/g,
      )) {
        used.add(match[1]!);
      }
    }
    expect([...used].sort()).toEqual([...ERROR_CODES, ...SETUP_CODES].sort());
    expect(ErrorResponseSchema.shape.error.shape.code.options).toEqual(
      ERROR_CODES,
    );
  });

  it("documents a status, retry hint, and action for every registered code", () => {
    const docs = readFileSync(
      new URL("../docs/errors.md", import.meta.url),
      "utf8",
    );
    const rows = [
      ...docs.matchAll(/^\| `([A-Z0-9_]+)` \| (\d+) \| ([^|]+) \| (.+) \|$/gm),
    ];
    const setup = rows.splice(ERROR_CODES.length);
    expect(setup.map((row) => [row[1], Number(row[2]), row[3]])).toEqual(
      CONNECTION_ERRORS.map(({ code, status, retryable }) => [
        code,
        status,
        String(retryable),
      ]),
    );
    expect(rows.map((row) => row[1])).toEqual(ERROR_CODES);
    expect(rows.map((row) => [Number(row[2]), row[3]])).toEqual(
      ERROR_CODES.map((code) => {
        const { status, retryable } = ERROR_CATALOG[code];
        return [
          status,
          code === "EMBEDDING_FAILED" ? "Depends on reason" : String(retryable),
        ];
      }),
    );
  });
});
