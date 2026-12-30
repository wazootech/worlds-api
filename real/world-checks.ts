import { expect } from "vitest";
import type { Client } from "./client";

const LABEL = "http://www.w3.org/2000/01/rdf-schema#label";
const COUNT = `SELECT (COUNT(*) AS ?n) { ?s <${LABEL}> ?o }`;

/** How long to wait between tries while vectors become searchable. */
const VECTOR_WAIT_MS = 10_000;

/** The most requests that one reindex may take, with retries. */
const REINDEX_CALLS = 5;

const fact = (id: string, text: string) =>
  `<urn:e2e:${id}> <${LABEL}> "${text}" .`;

/** countOf counts the labelled facts of a World. */
export async function countOf(data: Client, world: string): Promise<number> {
  const found = await data("POST", `/worlds/${world}/sparql`, {
    query: COUNT,
  });
  return Number(found.results.bindings[0].n.value);
}

/** add imports facts into a World. */
export async function add(data: Client, world: string, facts: string[]) {
  await data("POST", `/worlds/${world}/import`, {
    data: facts.join("\n"),
    contentType: "application/n-triples",
  });
}

/**
 * checkData imports a small and a large batch, then reads them back by query,
 * search and export. The large batch is what would pass a Worker's CPU limit.
 */
export async function checkData(data: Client, world: string) {
  const long = "The keeper wrote down the weather and the tide. ".repeat(14);
  const small = Array.from({ length: 100 }, (_, i) =>
    fact(`s${i}`, `Note ${i} about lanterns`),
  );
  const large = Array.from({ length: 600 }, (_, i) =>
    fact(`l${i}`, `Notebook ${i} about harbors. ${long}`),
  );
  await add(data, world, small);
  await add(data, world, large);
  await data("POST", `/worlds/${world}/sparql`, {
    query: `INSERT DATA { ${fact("u", "Added by an update")} }`,
  });
  expect(await countOf(data, world)).toBe(701);
  const found = await data("POST", `/worlds/${world}/search`, {
    query: "lanterns",
    limit: 5,
  });
  expect(JSON.stringify(found.results)).toContain("lanterns");
  const file = await data<string>(
    "GET",
    `/worlds/${world}/export?format=application/n-quads`,
  );
  const exported = file.split("\n").filter((line) => line.includes(LABEL));
  expect(exported).toHaveLength(701);
}

/** reindex gives every fact its vector, which a change of model asks for. */
async function reindex(data: Client, world: string) {
  let status: string | undefined;
  for (let call = 0; call < REINDEX_CALLS; call++) {
    ({ status } = await data("POST", `/worlds/${world}/reindex`));
    if (status === "completed") return;
  }
  throw new Error(`reindex ended as ${status}`);
}

/**
 * checkMeaning searches with words the fact does not contain, using the
 * embedding key stored on the account.
 */
export async function checkMeaning(data: Client, world: string) {
  await data("PATCH", `/worlds/${world}`, {
    embeddingModel: "openai/text-embedding-3-small",
  });
  await reindex(data, world);
  await add(data, world, [
    fact("bread", "Sourdough needs a long rise in a cool kitchen"),
    fact("bees", "Honeybees dance to tell the hive where flowers are"),
  ]);
  for (let attempt = 0; attempt < 12; attempt++) {
    const found = await data("POST", `/worlds/${world}/search`, {
      query: "insects that communicate by moving",
      limit: 1,
    });
    const byMeaning = ["semantic", "hybrid"].includes(found.mode ?? "");
    if (byMeaning && JSON.stringify(found.results).includes("e2e:bees")) return;
    await new Promise((done) => setTimeout(done, VECTOR_WAIT_MS));
  }
  throw new Error("search by meaning never found the fact");
}

/** Rewind takes a database back to what it held before `change` ran. */
export type Rewind = (
  databaseId: string,
  change: () => Promise<void>,
) => Promise<void>;

/** checkRewind adds a fact, and expects the rewind to take it away again. */
export async function checkRewind(
  data: Client,
  world: string,
  databaseId: string,
  rewind: Rewind,
  settleMs: number,
) {
  const before = await countOf(data, world);
  await rewind(databaseId, async () => {
    await add(data, world, [fact("later", "Written after the bookmark")]);
    expect(await countOf(data, world)).toBe(before + 1);
  });
  // A restore cancels queries, so the first ones may fail.
  await expect
    .poll(() => countOf(data, world), { timeout: settleMs, interval: 5_000 })
    .toBe(before);
}
