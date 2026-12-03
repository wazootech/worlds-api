import type { Context } from "hono";
import { DataFactory } from "@wazootech/sparql-engine/data-model";
import type { getWorldSdk } from "../../lib/world-db";
import { sha256Hex } from "../../lib/crypto";
import { respond } from "../../lib/respond";
import type { WriteProvenance } from "../../lib/provenance";
import { quadToNQuad, type QuadRow } from "./nquads";

const { literal, namedNode, quad } = DataFactory;

export type WorldSdk = Awaited<ReturnType<typeof getWorldSdk>>;

export async function importJsonQuads(
  c: Context,
  client: WorldSdk,
  data: string,
  quadsCap: number,
  provenance?: WriteProvenance,
) {
  const items = JSON.parse(data) as QuadRow[];
  if (items.length > quadsCap) {
    return respond(
      c,
      {
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: `Import exceeds the ${quadsCap} quad limit per request`,
        },
      },
      413,
    );
  }
  await client.import({
    source: {
      kind: "serialized",
      contentType: "application/n-quads",
      data: items.map(quadToNQuad).join(""),
    },
    ...(provenance && { provenance }),
  });

  return respond(c, { imported: { quads: items.length, chunks: 0 } });
}

export async function importTextChunks(
  c: Context,
  client: WorldSdk,
  data: string,
  quadsCap: number,
  provenance?: WriteProvenance,
) {
  const lines = data
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length > quadsCap) {
    return respond(
      c,
      {
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: `Import exceeds the ${quadsCap} chunk limit per request`,
        },
      },
      413,
    );
  }

  // Named after the document's text and the line's place, as the SDK labels
  // blank nodes: the same text again adds nothing, and two texts share no item.
  const document = (await sha256Hex(data)).slice(0, 32);
  // Passed on as quads, not as N-Quads: a line is text even when it looks like
  // an address, and nothing has to be escaped and read back.
  const quads = lines.map((text, index) =>
    quad(
      namedNode(`urn:wazoo:chunk:${document}:${index}`),
      namedNode("http://schema.org/text"),
      literal(text),
      namedNode(`urn:wazoo:import:${document}:${index}`),
    ),
  );

  await client.import({
    source: { kind: "quads", quads },
    ...(provenance && { provenance }),
  });

  return respond(c, {
    imported: { quads: 0, chunks: quads.length },
  });
}
