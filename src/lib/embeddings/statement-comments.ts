/** The end of the text whose opening quote is at `start`. */
function textEnd(data: string, start: number): number {
  const one = data[start]!;
  const quote = data.startsWith(one.repeat(3), start) ? one.repeat(3) : one;
  let at = start + quote.length;
  while (at < data.length && !data.startsWith(quote, at)) {
    at += data[at] === "\\" ? 2 : 1;
  }
  return at + quote.length;
}

/** Where `mark` is next, or the end of the data. */
function next(data: string, mark: string, from: number): number {
  const at = data.indexOf(mark, from);
  return at < 0 ? data.length : at;
}

/**
 * statementComments yields the comments of an N-Quads file that are lines of
 * their own, before, between or after its statements. A line that looks like a
 * comment can also be inside a text, because the import accepts texts in triple
 * quotes, which can have several lines.
 */
export function* statementComments(data: string): Generator<string> {
  let inStatement = false;
  for (let at = 0; at < data.length; at++) {
    const char = data[at]!;
    if (char === "#") {
      const end = next(data, "\n", at);
      const ownLine = at === 0 || data[at - 1] === "\n";
      if (ownLine && !inStatement) yield data.slice(at, end);
      at = end;
    } else if (char === ".") {
      // Also inside a number or a label, but there more of the word follows.
      inStatement = false;
    } else if (!/\s/.test(char)) {
      inStatement = true;
      if (char === '"' || char === "'") at = textEnd(data, at) - 1;
      // An address can have a #. The start of a quoted triple, <<, is none.
      else if (char === "<" && data[at + 1] === "<") at++;
      else if (char === "<") at = next(data, ">", at);
    }
  }
}
