// Builds the connector and writes it into src/, as worlds-api hands it out
// (docs/connector-setup-api.md). Run it after a change in connector/.
// With --check, it only fails when the file in src/ is old.
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

execSync(
  "npx wrangler deploy --dry-run -c connector/wrangler.toml --outdir dist --minify",
  { stdio: "ignore" },
);
const content = readFileSync("connector/dist/index.js", "utf8").replace(
  /\n?\/\/# sourceMappingURL=.*\s*$/,
  "\n",
);
const { version } = JSON.parse(readFileSync("connector/package.json", "utf8"));
const [, compatibilityDate] = /^compatibility_date = "(.*)"$/m.exec(
  readFileSync("connector/wrangler.toml", "utf8"),
);
const file = {
  file: "connector.js",
  content,
  sha256: createHash("sha256").update(content).digest("hex"),
  version,
  compatibilityDate,
};
const path = "src/lib/connections/worker-file.gen.ts";
const source = `// Written by \`pnpm run embed:connector\`. Do not edit.
/** WORKER_FILE is the built connector, as it is uploaded to a user's account. */
export const WORKER_FILE = ${JSON.stringify(file, null, 2)};
`;
if (process.argv.includes("--check")) {
  if (readFileSync(path, "utf8") !== source) {
    console.error(`${path} is old. Run: pnpm run embed:connector`);
    process.exit(1);
  }
} else {
  writeFileSync(path, source);
}
