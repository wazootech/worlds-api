import type { Context } from "hono";
import type { Env } from "@/env";
import { DataFactory } from "@wazootech/sparql-engine/data-model";
import { sha256Hex } from "@/lib/crypto";
import { respondError } from "@/lib/error-response";
import { factStore } from "@/lib/fact-store";
import type { ImportStamp } from "@/lib/provenance";
import { respond } from "@/lib/respond";
import { warningFields } from "@/lib/shacl-warnings";
import type { WorldDatabaseRef } from "@/lib/world-db";
import { countImported, type WorldSdk } from "./import-branches";
import { withoutHttpText } from "./known-text";
import { HTTPS_TEXT } from "./text-predicates";

const { literal, namedNode, quad } = DataFactory;

/** ImportTextOptions is where the text goes, and who sent it. */
export interface ImportTextOptions extends ImportStamp {
  env: Env;
  ref: WorldDatabaseRef;
}

/** importTextChunks stores each line of a text that isn't empty as one fact. */
export async function importTextChunks(
  c: Context,
  client: WorldSdk,
  data: string,
  quadsCap: number,
  { env, ref, provenance, sourceIgnored }: ImportTextOptions,
) {
  const lines = data
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length > quadsCap) {
    return respondError(c, {
      code: "PAYLOAD_TOO_LARGE",
      message: `Import exceeds the ${quadsCap} chunk limit per request`,
    });
  }

  // Named after the document's text and the line's place, as the SDK labels
  // blank nodes: the same text again adds nothing, and two texts share no item.
  const document = (await sha256Hex(data)).slice(0, 32);
  // Passed on as quads, not as N-Quads: a line is text even when it looks like
  // an address, and nothing has to be escaped and read back.
  const quads = lines.map((text, index) =>
    quad(
      namedNode(`urn:wazoo:chunk:${document}:${index}`),
      namedNode(HTTPS_TEXT),
      literal(text),
      namedNode(`urn:wazoo:import:${document}:${index}`),
    ),
  );

  const result = await client.import({
    source: {
      kind: "quads",
      quads: await withoutHttpText(factStore(env, ref).db, ref, quads),
    },
    ...(provenance && { provenance }),
  });

  // Every accepted line counts, also one that was there already.
  countImported(c, quads.length);
  return respond(c, {
    imported: { quads: 0, chunks: quads.length },
    ...(sourceIgnored && { sourceIgnored }),
    ...(await warningFields(c, result)),
  });
}
