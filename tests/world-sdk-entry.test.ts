import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..", "src");
const SDK_FACTORY = "createCloudflareWorldsSdk";
/** The one file allowed to open the SDK: getWorldSdk scopes and meters it. */
const ENTRY = "lib/world-db.ts";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

describe("world SDK entry", () => {
  it("opens the world SDK only in getWorldSdk's file", () => {
    const files = sourceFiles(SRC);
    expect(files.length).toBeGreaterThan(50);
    const importers = files
      .filter((file) => readFileSync(file, "utf8").includes(SDK_FACTORY))
      .map((file) => relative(SRC, file).replaceAll("\\", "/"));
    expect(importers).toEqual([ENTRY]);
  });
});
