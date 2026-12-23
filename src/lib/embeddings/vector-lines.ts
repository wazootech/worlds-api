import { EMBEDDING_DIMENSIONS } from "./catalog";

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
