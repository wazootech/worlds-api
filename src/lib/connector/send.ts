import { answerText, ConnectorFailure } from "./answer";
import type { Reading } from "./memory";
import { sizeOf } from "./size";
import { type SigningKey, signedHeaders, timedId } from "./signing";

/** ConnectorAccess is where a connector is, and what it accepts. */
export interface ConnectorAccess {
  /** `https://<worker>.<subdomain>.workers.dev`, as checked at activation. */
  address: string;
  signing: SigningKey;
}

/** CallOptions are the limits of one request, and the ID that it repeats. */
export interface CallOptions {
  /** Set it to repeat a write that may have happened. */
  id?: string;
  /** Most bytes of the answer. */
  maxAnswer?: number;
  /** Most milliseconds for one try, with its whole answer. */
  timeout?: number;
  /** Counts the memory of the answer, together with others of one result. */
  reading?: Reading;
  /** The answer is JSON from rowsAsJson. */
  rows?: boolean;
  /** The caller sends less after CPU_LIMIT, so the same is not sent again. */
  splits?: boolean;
}

/** Longer than D1 lets a batch run, which is 30 seconds. */
const TIMEOUT = 35_000;
const MAX_ANSWER = 5_000_000;
/** sendOnce signs and sends one request, and follows no redirect. */
export async function sendOnce(
  { address, signing }: ConnectorAccess,
  method: string,
  path: string,
  body: string,
  options: CallOptions = {},
): Promise<string> {
  const url = new URL(path, address);
  if (url.protocol !== "https:") throw new ConnectorFailure("UNREACHABLE");
  const { id = timedId(), maxAnswer = MAX_ANSWER, reading, rows } = options;
  let counted = 0;
  const count = (bytes: number) => {
    reading?.add(bytes);
    counted += bytes;
  };
  const headers = await signedHeaders(signing, { method, url, id, body });
  let response: Response;
  try {
    response = await fetch(url.href, {
      method,
      headers,
      ...(method !== "GET" && { body }),
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeout ?? TIMEOUT),
    });
    const text = await answerText(response, maxAnswer, (size) => {
      count(2 * size - counted);
    });
    const size = sizeOf(text, rows === true);
    count(Math.max(0, size.all - counted));
    reading?.passes(size.text);
    return text;
  } catch (error) {
    reading?.remove(counted);
    if (error instanceof ConnectorFailure) throw error;
    throw new ConnectorFailure("UNREACHABLE", undefined, { cause: error });
  }
}
