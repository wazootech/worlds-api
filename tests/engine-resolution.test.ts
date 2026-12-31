import { createRequire } from "node:module";
import { expect, it } from "vitest";

const fromApi = createRequire(import.meta.url);
const engine = "@wazootech/sparql-engine";

// A new direct dependency can leave the stores on the previous engine when
// their version ranges no longer overlap. Check the installed graph itself.
// The reasoner is a dependency of the Cloudflare store, not of the API.
it.each([
  "@wazootech/worlds-sdk",
  "@wazootech/worlds-cloudflare",
  "@wazootech/worlds-sqlite",
  "@wazootech/worlds-cloudflare > @wazootech/reasoner",
])("%s resolves the same SPARQL engine as the API", (path) => {
  const fromPackage = path
    .split(" > ")
    .reduce((from, name) => createRequire(from.resolve(name)), fromApi);
  expect(fromPackage.resolve(engine)).toBe(fromApi.resolve(engine));
});
