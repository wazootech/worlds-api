/** Bytes in memory for each value of a list of rows, as measured. */
const ROW_VALUE = 40;
/** The same for objects, whose names can all be different. */
const OBJECT_VALUE = 100;
/** Bytes become a list of numbers: this much more for each character. */
const BLOB = 4;

/** Where the text ends that starts at `start`. */
function endOfText(json: string, start: number): number {
  for (let end = start; ;) {
    end = json.indexOf('"', end + 1);
    if (end < 0) return json.length;
    let slashes = 0;
    while (json[end - 1 - slashes] === "\\") slashes++;
    if (slashes % 2 === 0) return end;
  }
}

/**
 * sizeOf estimates the memory of a JSON text together with what it is parsed to.
 * It only looks, since `[[],[],...]` takes many times its length. `rows` is JSON
 * from rowsAsJson. The text itself is needed only until it is parsed.
 */
export function sizeOf(json: string, rows: boolean) {
  let values = 0;
  let blobs = 0;
  for (let at = 0; at < json.length; at++) {
    const char = json[at];
    if (char === '"') {
      const end = endOfText(json, at);
      if (rows && json[at + 1] === "b") blobs += end - at;
      at = end;
    } else if (char === "," || char === "[" || char === "{") values++;
  }
  // One such character makes all of them take two bytes.
  const width = /[\u0100-\uffff]/.test(json) ? 2 : 1;
  const text = width * json.length;
  const parsed = values * (rows ? ROW_VALUE : OBJECT_VALUE) + blobs * BLOB;
  // The parsed values are copies of parts of the text.
  return { text, all: 2 * text + parsed };
}
