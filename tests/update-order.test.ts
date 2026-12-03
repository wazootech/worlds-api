import { describe, expect, it, vi } from "vitest";
import {
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";

// Runs the real @wazootech/worlds-cloudflare engine. Each operation of one
// SPARQL update must work on the result of the one before.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

async function update(query: string) {
  const path = `/worlds/${WORLD_A}/sparql`;
  const body = JSON.stringify({ query });
  const res = await http(makeEnv(), "w-token", path, { method: "POST", body });
  expect(res.status, await res.clone().text()).toBeLessThan(300);
}

async function stored() {
  const path = `/worlds/${WORLD_A}/export?format=application%2Fn-quads`;
  const res = await http(makeEnv(), "w-token", path);
  expect(res.status).toBe(200);
  return (await res.text()).trim();
}

const X = '<urn:x> <urn:p> "1" .';
const KEPT = '<urn:kept> <urn:q> "2" .';

describe("a SPARQL update with several operations", () => {
  for (const before of [KEPT, `${KEPT} ${X}`]) {
    const state = before === KEPT ? "new" : "already stored";

    for (const remove of [
      `DELETE DATA { ${X} }`,
      "DELETE WHERE { ?s <urn:p> ?o }",
    ]) {
      it(`deletes a fact it inserted that was ${state}: ${remove}`, async () => {
        await update(`INSERT DATA { ${before} }`);
        await update(`INSERT DATA { ${X} } ; ${remove}`);
        expect(await stored()).toBe(KEPT);
      });
    }

    it(`clears a fact it inserted that was ${state}`, async () => {
      await update(`INSERT DATA { ${before} }`);
      await update(`INSERT DATA { ${X} } ; CLEAR ALL`);
      expect(await stored()).toBe("");
    });
  }

  it("keeps a fact it deleted and inserted again", async () => {
    await update(`INSERT DATA { ${X} }`);
    await update(`DELETE DATA { ${X} } ; INSERT DATA { ${X} }`);
    expect(await stored()).toBe(X);
  });
});
