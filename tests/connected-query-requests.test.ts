import { expect, it, vi } from "vitest";
import {
  addWorld,
  http,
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

it.each([
  ["9,000 short facts", 9_000, "otter", "SELECT * { ?s ?p ?o }", 1_000],
  [
    "9,500 French facts",
    9_500,
    "La loutre se repose près de l’eau.",
    "SELECT * { ?s <urn:p> ?o } LIMIT 900",
    900,
  ],
])("queries %s in 10 requests, without a write", async (_, ...test) => {
  const [count, text, query, rows] = test;
  const env = makeEnv();
  connect();
  await addWorld(WORLD_B, "ns-1");
  placeWorld(WORLD_B);
  const data = Array.from(
    { length: count },
    (_, i) => `<urn:s:${i}> <urn:p> "${text} ${i}" .`,
  ).join("\n");
  const loaded = await http(env, "w-token", `/worlds/${WORLD_B}/import`, {
    method: "POST",
    body: JSON.stringify({ data }),
  });
  expect(loaded.status).toBe(200);
  // The first time, the driver learns which queries have large results.
  await sparql(env, WORLD_B, query);
  network.sent = [];
  const res = await sparql(env, WORLD_B, query);
  const { results } = (await res.json()) as any;
  expect(results.bindings).toHaveLength(rows);
  expect(network.sent).toEqual(Array(10).fill("POST /v1/read"));
});
