import { createRequire } from "node:module";
import { expect, it } from "vitest";

const fromApi = createRequire(import.meta.url);
const engine = "@wazootech/sparql-engine";

// A new direct dependency can leave the stores on the previous engine when
// their version ranges no longer overlap. Check the installed graph itself.
it.each([
  "@wazootech/worlds-sdk",
  "@wazootech/worlds-cloudflare",
  "@wazootech/worlds-sqlite",
])("%s resolves the same SPARQL engine as the API", (name) => {
  const fromStore = createRequire(fromApi.resolve(name));
  expect(fromStore.resolve(engine)).toBe(fromApi.resolve(engine));
});
