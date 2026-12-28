import { expect, it, vi } from "vitest";
import {
  addWorld,
  importTurtle,
  makeEnv,
  sparql,
  useCleanupHarness,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";
import {
  connect,
  openTestStore,
  placeWorld,
  useConnectedDatabase,
} from "./helpers/connected-database";

vi.mock("@/lib/fact-store/connected", () => ({
  openConnectedStore: (env: any, id: string) => openTestStore(env, id),
}));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
useCleanupHarness();
const network = useConnectedDatabase();

it("queries 9,000 short facts in few requests, without a write", async () => {
  const env = makeEnv();
  connect();
  await addWorld(WORLD_B, "ns-1");
  placeWorld(WORLD_B);
  const texts = Array.from({ length: 9_000 }, (_, i) => `otter ${i}`);
  expect((await importTurtle(env, WORLD_B, ...texts)).status).toBe(200);
  const query = "SELECT * WHERE { ?s ?p ?o }";
  // The first time, the driver learns which queries have large results.
  await sparql(env, WORLD_B, query);
  network.sent = [];
  const res = await sparql(env, WORLD_B, query);
  const { results } = (await res.json()) as any;
  expect(results.bindings).toHaveLength(1_000);
  expect(network.sent).toEqual(Array(10).fill("POST /v1/read"));
});
