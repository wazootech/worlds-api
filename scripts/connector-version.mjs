// Fails when the connector's file changed since a commit, but its version was not
// raised. The Console offers an update only when the version is another one, so
// people who connected earlier would silently keep the old code. It compares the
// built file, so a new build tool counts too.
//
//   node scripts/connector-version.mjs origin/main
//
// CI compares a pull request's merge commit with its first parent, HEAD^1.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PATH = "src/lib/connections/worker-file.gen.ts";

/** Reads the JSON in worker-file.gen.ts, which embed-connector.mjs wrote. */
const fileIn = (source) =>
  JSON.parse(source.slice(source.indexOf("{"), source.lastIndexOf("}") + 1));

/** isRaised says whether `now` is a later version than `before`. */
function isRaised(before, now) {
  const [a, b] = [before, now].map((one) => one.split(".").map(Number));
  const part = b.findIndex((number, index) => number !== a[index]);
  return part >= 0 && b[part] > a[part];
}

/** versionProblem says what is wrong between two texts of worker-file.gen.ts, or null. */
export function versionProblem(before, now) {
  const [a, b] = [fileIn(before), fileIn(now)];
  const isSame = ["file", "content", "compatibilityDate"].every(
    (key) => a[key] === b[key],
  );
  if (isSame || isRaised(a.version, b.version)) return null;
  return `The connector changed, but its version went from ${a.version} to ${b.version}. Raise "version" in connector/package.json, then run: pnpm run embed:connector`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , base] = process.argv;
  if (!base) throw new Error("Name the commit to compare with");
  const before = execFileSync("git", ["show", `${base}:${PATH}`], {
    encoding: "utf8",
  });
  const problem = versionProblem(before, readFileSync(PATH, "utf8"));
  if (problem) {
    console.error(`::error file=connector/package.json::${problem}`);
    process.exit(1);
  }
  console.log("The connector's version is right.");
}
