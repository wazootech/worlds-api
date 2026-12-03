import { describe, expect, it, vi } from "vitest";
import {
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";

// Runs the real @wazootech/worlds-cloudflare engine. N-Quads always marks a
// blank node with `_:`, so the other formats are compared with it.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

async function importData(data: string, contentType: string) {
  const res = await http(makeEnv(), "w-token", `/worlds/${WORLD_A}/import`, {
    method: "POST",
    body: JSON.stringify({ data, contentType }),
  });
  expect(res.status).toBe(200);
}

async function exportAs(format: string) {
  const path = `/worlds/${WORLD_A}/export?format=${encodeURIComponent(format)}`;
  const res = await http(makeEnv(), "w-token", path);
  expect(res.status).toBe(200);
  return res.text();
}

/** The label N-Quads gives to the only blank node in the world. */
async function blankLabel() {
  const labels = new Set(
    (await exportAs("application/n-quads")).match(/_:[A-Za-z0-9_]+/g),
  );
  expect(labels.size).toBe(1);
  return [...labels][0]!;
}

describe("blank nodes in exports", () => {
  it("are marked in JSON as subject, object and graph", async () => {
    await importData(
      [
        "<urn:ann> <urn:home> _:h .",
        '_:h <urn:city> "Turin" .',
        '<urn:ann> <urn:note> "n" _:h .',
      ].join("\n"),
      "application/n-quads",
    );
    const label = await blankLabel();
    const { quads } = JSON.parse(await exportAs("application/json"));
    expect(quads).toHaveLength(3);
    expect(quads).toEqual(
      expect.arrayContaining([
        { subject: "urn:ann", predicate: "urn:home", object: label },
        { subject: label, predicate: "urn:city", object: "Turin" },
        {
          subject: "urn:ann",
          predicate: "urn:note",
          object: "n",
          graph: label,
        },
      ]),
    );
  });

  it("are marked in JSON-LD as subject, object and graph", async () => {
    await importData(
      [
        "<urn:ann> <urn:home> _:h .",
        '_:h <urn:city> "Turin" .',
        '<urn:ann> <urn:note> "n" _:h .',
      ].join("\n"),
      "application/n-quads",
    );
    const label = await blankLabel();
    const graphs = JSON.parse(await exportAs("application/ld+json"))["@graph"];
    expect(graphs).toHaveLength(2);
    expect(graphs).toContainEqual({
      "@graph": expect.arrayContaining([
        { "@id": "urn:ann", "urn:home": [{ "@id": label }] },
        { "@id": label, "urn:city": [{ "@value": "Turin" }] },
      ]),
    });
    expect(graphs).toContainEqual({
      "@id": label,
      "@graph": [{ "@id": "urn:ann", "urn:note": [{ "@value": "n" }] }],
    });
  });

  it("are marked in plain text", async () => {
    await importData('[] <http://schema.org/text> "a line" .', "text/turtle");
    expect(await exportAs("text/plain")).toBe(`${await blankLabel()}\ta line`);
  });
});
