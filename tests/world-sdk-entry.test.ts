import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createCloudflareWorldsSdk } from "@wazootech/worlds-cloudflare";
import { describe, expect, it } from "vitest";
import * as worldDb from "@/lib/world-db";

const SRC = join(__dirname, "..", "src");
/** The package that opens a world's store, with or without a subpath. */
const STORE_PACKAGE = /^@wazootech\/worlds-cloudflare(\/|$)/;

/**
 * The values each file may import from the store package. Only world-db.ts,
 * where getWorldSdk scopes and meters the SDK, may take anything that opens a
 * world; the rest are helpers that read or write nothing by themselves. A new
 * import (a store class, a driver, the factory elsewhere) fails until it is
 * reviewed and listed here.
 */
const ALLOWED: Record<string, string[]> = {
  "lib/world-db.ts": ["createCloudflareWorldsSdk"],
  "lib/embeddings/vectors/cleanup.ts": ["buildSearchResultId"],
  // Back-fill writes are metered by hand there (#184); see Lib.spec.md.
  "routes/infer/backfill.ts": ["backfillInference"],
  // Only lists the engine's tables, to compare a user's database with them.
  "lib/connections/definitions.ts": ["D1SchemaBuilder"],
  // The engine's own sizes for one batch, to split large writes like it does.
  "lib/world-storage/limited-database.ts": [
    "DEFAULT_D1_MAX_BATCH_WEIGHT",
    "DEFAULT_D1_MAX_WRITE_BATCH_SIZE",
    "d1StatementWeight",
  ],
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")
      ? [path]
      : [];
  });
}

/** The value names a file imports or re-exports from the store package. */
function storeImports(text: string): string[] {
  const names: string[] = [];
  const statements =
    /(import|export)\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/g;
  for (const [, , typeOnly, clause, from] of text.matchAll(statements)) {
    if (!STORE_PACKAGE.test(from!) || typeOnly) continue;
    const braces = clause!.match(/\{([^}]*)\}/)?.[1];
    if (braces === undefined) {
      names.push(clause!.trim()); // a default or namespace import: all of it
      continue;
    }
    for (const part of braces.split(",")) {
      const name = part.trim();
      if (name && !name.startsWith("type "))
        names.push(name.split(/\s+as\s+/)[0]!);
    }
  }
  const dynamic = /(import|require)\(\s*["']([^"']+)["']\s*\)/g;
  for (const [, , from] of text.matchAll(dynamic)) {
    if (STORE_PACKAGE.test(from!)) names.push("import()");
  }
  return names.sort();
}

describe("world SDK entry", () => {
  it("opens the world SDK only in getWorldSdk's file", () => {
    const files = sourceFiles(SRC);
    expect(files.length).toBeGreaterThan(50);
    const imports: Record<string, string[]> = {};
    for (const file of files) {
      const names = storeImports(readFileSync(file, "utf8"));
      if (names.length)
        imports[relative(SRC, file).replaceAll("\\", "/")] = names;
    }
    expect(imports).toEqual(ALLOWED);
    // world-db.ts may use the factory but must not hand it out, by any name.
    expect(Object.values(worldDb)).not.toContain(createCloudflareWorldsSdk);
  });
});
