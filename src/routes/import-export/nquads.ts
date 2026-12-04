export interface QuadRow {
  subject: string;
  predicate: string;
  object: string;
  graph?: string;
}

export function quadToNQuad(quad: QuadRow) {
  const subject = node(quad.subject);
  const predicate = namedNode(quad.predicate);
  const object =
    isNamedNodeValue(quad.object) || isBlankNodeLabel(quad.object)
      ? node(quad.object)
      : literal(quad.object);
  const graph = quad.graph ? ` ${node(quad.graph)}` : "";
  return `${subject} ${predicate} ${object}${graph} .\n`;
}

// Labels the store makes have only a-z, 0-9 and "_". Rows written by hand, and
// older data, can have other letters and dots.
const BLANK_NODE_LABEL =
  /^_:[\p{L}\p{N}_](?:[\p{L}\p{N}\p{M}_.-]*[\p{L}\p{N}\p{M}_-])?$/u;

/** Whether a value is a blank node as exports write it, such as `_:b1`. */
export function isBlankNodeLabel(value: string) {
  return BLANK_NODE_LABEL.test(value);
}

function node(value: string) {
  return isBlankNodeLabel(value) ? value : namedNode(value);
}

function namedNode(value: string) {
  return `<${value.replace(/[<>]/g, "")}>`;
}

function literal(value: string) {
  return `"${value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")}"`;
}

function isNamedNodeValue(value: string) {
  return /^https?:\/\//.test(value) || /^urn:/.test(value);
}
