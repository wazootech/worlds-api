import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("hands out the connector that is in this repository", () => {
  const check = () =>
    execFileSync("node", ["scripts/embed-connector.mjs", "--check"], {
      encoding: "utf8",
    });
  expect(check).not.toThrow();
}, 60_000);
