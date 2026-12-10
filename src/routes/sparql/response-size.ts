/** ResponseSizeError stops a result before its body is built. */
export class ResponseSizeError extends Error {
  constructor(limit: number) {
    super(
      `The SPARQL result is larger than the limit of ${limit} bytes, so none of it was returned. Select fewer variables, ask for fewer rows with LIMIT and OFFSET, or read large values one at a time.`,
    );
    this.name = "ResponseSizeError";
  }
}

/**
 * ResponseSize adds up the bytes a JSON body will take, without building it:
 * UTF-8, escapes, names and punctuation included. A value that several rows
 * share is one string in memory but is written out in each of them, so it
 * counts every time. Throws as soon as the total passes the limit, so the work
 * is bounded by the limit and not by the result.
 */
export class ResponseSize {
  private left: number;

  constructor(private readonly limit: number) {
    this.left = limit;
  }

  /** add counts plain JSON data the way JSON.stringify writes it. */
  add(value: unknown): void {
    if (typeof value === "string") return this.addText(value);
    if (typeof value !== "object" || value === null) {
      return this.take(String(value).length);
    }
    this.take(2); // the brackets
    let first = true;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (!first) this.take(1); // the comma
        first = false;
        this.add(item);
      }
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue; // left out of the body
      this.take(first ? 1 : 2); // the colon, and the comma before the name
      first = false;
      this.addText(key);
      this.add(item);
    }
  }

  /** take counts bytes that are known already. */
  take(bytes: number): void {
    this.left -= bytes;
    if (this.left < 0) throw new ResponseSizeError(this.limit);
  }

  private addText(text: string): void {
    // Every UTF-16 unit takes at least one byte, so this settles most of the
    // count, and refuses a text that is too long without reading it.
    this.take(text.length + 2);
    let extra = 0;
    for (let i = 0; i < text.length; i += 1) {
      const unit = text.charCodeAt(i);
      if (unit >= 0x20 && unit < 0x80) {
        if (unit === 0x22 || unit === 0x5c) extra += 1; // \" and \\
      } else if (unit < 0x20) {
        extra += SHORT_ESCAPES.has(unit) ? 1 : 5; // \n or \u0001
      } else if (unit < 0x800) {
        extra += 1;
      } else if (unit < 0xd800 || unit > 0xdfff) {
        extra += 2;
      } else if (unit < 0xdc00 && isLowSurrogate(text.charCodeAt(i + 1))) {
        extra += 2; // a pair: two units, four bytes
        i += 1;
      } else {
        extra += 5; // half a pair is escaped, like \ud800
      }
    }
    this.take(extra);
  }
}

/** Control characters with a two-character escape: \b \t \n \f \r. */
const SHORT_ESCAPES: ReadonlySet<number> = new Set([8, 9, 10, 12, 13]);

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}
