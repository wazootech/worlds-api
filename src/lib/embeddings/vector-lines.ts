import { sha256Hex } from "@/lib/crypto";
import { EMBEDDING_DIMENSIONS } from "./catalog";
import type { EmbeddingServiceLike } from "./service";

/**
 * A vector in an N-Quads file is a comment line after the fact it belongs to:
 *
 *     #wazoo-vector-1 <model> <size> <SHA-256 of the text> <vector>
 *
 * The vector is base64 of its numbers as little-endian 32-bit floats, as the
 * database stores them. Every line names its model, so a file can be split at
 * any fact, and software that doesn't know the lines reads the facts alone.
 */
export const VECTOR_LINE = "#wazoo-vector-1 ";

/** The bytes of a stored vector. */
export const VECTOR_BYTES = EMBEDDING_DIMENSIONS * 4;

/** vectorLine writes a vector that is given as hexadecimal bytes. */
export function vectorLine(model: string, textHash: string, hex: string) {
  const vector = Buffer.from(hex, "hex").toString("base64");
  return `${VECTOR_LINE}${model} ${EMBEDDING_DIMENSIONS} ${textHash} ${vector}\n`;
}

// Only \n ends a line. With the m flag, ^ also matches after U+2028 and U+2029,
// which a fact can hold as they are.
const ANY_VERSION = /(?:^|\n)(#wazoo-vector-[^\n]*)/g;
const LINE =
  /^#wazoo-vector-1 (\S{1,200}) (\d{1,6}) ([0-9a-f]{64}) ([A-Za-z0-9+/]+={0,2})\r?$/;
/** Models return vectors of length 1. Far from it, a score is no number. */
const LENGTHS = { least: 0.001, most: 1000 };

/** Thrown for vectors that can't be used. Its message is for the caller. */
export class VectorsError extends Error {}

/**
 * readVectorLines reads the vectors in an N-Quads file by the hash of their
 * text. It checks every line, because the file comes from the caller.
 */
export function readVectorLines(
  data: string,
  model: string,
): Map<string, number[]> {
  const vectors = new Map<string, number[]>();
  for (const [, line = ""] of data.matchAll(ANY_VERSION)) {
    const [, from, size, textHash, base64] = LINE.exec(line) ?? [];
    if (!from || !textHash || !base64) {
      throw new VectorsError("A vector line can't be read.");
    }
    if (from !== model || Number(size) !== EMBEDDING_DIMENSIONS) {
      throw new VectorsError(
        `The vectors are from ${from} with size ${size}, but the world uses ${model} with size ${EMBEDDING_DIMENSIONS}.`,
      );
    }
    const vector = readVector(base64);
    // A provider answers the same text a little differently each time, so the
    // facts that share a text can have different vectors. Any of them will do.
    if (!vectors.has(textHash)) vectors.set(textHash, vector);
  }
  return vectors;
}

function readVector(base64: string): number[] {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length !== VECTOR_BYTES) {
    throw new VectorsError(
      `A vector has ${bytes.length} bytes, not ${VECTOR_BYTES}.`,
    );
  }
  const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) =>
    bytes.readFloatLE(i * 4),
  );
  const length = Math.hypot(...vector);
  // Also refuses a length that is not a number.
  if (!(length >= LENGTHS.least && length <= LENGTHS.most)) {
    throw new VectorsError("A vector has numbers that search can't use.");
  }
  return vector;
}

/** vectorLookup is an embedder that knows only these vectors and calls no one. */
export function vectorLookup(
  vectors: Map<string, number[]>,
): EmbeddingServiceLike {
  return {
    async embed(texts) {
      const found = await Promise.all(
        texts.map(async (text) => vectors.get(await sha256Hex(text))),
      );
      const known = found.filter((vector) => vector !== undefined);
      if (known.length < texts.length) {
        throw new VectorsError(
          `${texts.length - known.length} of ${texts.length} texts have no vector in this file.`,
        );
      }
      return known;
    },
  };
}
