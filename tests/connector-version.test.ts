import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { versionProblem } from "../scripts/connector-version.mjs";

const source = readFileSync("src/lib/connections/worker-file.gen.ts", "utf8");
/** The file with another version, and with other code or another date. */
const file = (version: string, content = "code", date = "2026-07-18") =>
  source.replace(
    /\{[\s\S]*\}/,
    () => JSON.stringify({ file: "c.js", content, version, compatibilityDate: date }), // prettier-ignore
  );

describe("the check of the connector's version", () => {
  it("reads the real file", () => {
    expect(versionProblem(source, source)).toBeNull();
    expect(versionProblem(file("0.0.1"), source)).toBeNull();
    expect(versionProblem(file("999.0.0"), source)).toContain("Raise");
  });

  it("allows the same file with the same version", () => {
    expect(versionProblem(file("0.1.0"), file("0.1.0"))).toBeNull();
  });

  it.each(["0.1.1", "0.2.0", "1.0.0", "0.1.10"])(
    "allows a change that raises 0.1.0 to %s",
    (version) => {
      expect(versionProblem(file("0.1.0"), file(version, "new"))).toBeNull();
    },
  );

  it.each([
    ["0.1.0", "0.1.0"],
    ["0.1.10", "0.1.9"],
    ["0.2.0", "0.1.5"],
    ["1.0.0", "0.9.9"],
  ])("refuses a change from %s to %s", (before, now) => {
    const problem = versionProblem(file(before), file(now, "new"));
    expect(problem).toContain(`from ${before} to ${now}`);
  });

  it("counts a new compatibility date as a change", () => {
    const now = file("0.1.0", "code", "2026-12-01");
    expect(versionProblem(file("0.1.0"), now)).toContain("Raise");
  });
});
