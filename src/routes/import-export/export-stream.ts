/**
 * The last line of an export that could not be read to its end. It is an error
 * in every format that has a syntax, so a parser refuses the file.
 */
export const INCOMPLETE = "\n!export incomplete: the rest could not be read\n";

/**
 * textStream reads the next text when the client has taken the one before. When
 * a read fails, the status is long sent and the runtime may end the body as if
 * it were whole, so the body itself says that it is not.
 */
export function textStream(
  texts: AsyncGenerator<string, void, undefined>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let failure: { error: unknown } | undefined;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (failure) return controller.error(failure.error);
        try {
          const { done, value } = await texts.next();
          if (done) controller.close();
          else controller.enqueue(encoder.encode(value));
        } catch (error) {
          console.error("export stopped before its end", error);
          // An error now would drop the line, so it follows with the next pull.
          failure = { error };
          controller.enqueue(encoder.encode(INCOMPLETE));
        }
      },
      async cancel() {
        await texts.return(undefined);
      },
    },
    { highWaterMark: 0 },
  );
}
