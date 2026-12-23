import { answerText, ConnectorFailure } from "./answer";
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
}

/** Longer than D1 lets a batch run, which is 30 seconds. */
const TIMEOUT = 35_000;
const MAX_ANSWER = 5_000_000;
/** The pauses before the next tries. */
const PAUSES = [200, 1_000];
/** After a write without a clear answer, only its own ID can tell what happened. */
const WRITE_PAUSES = [...PAUSES, 3_000, 8_000];
/** No try starts later than this, so a write's ID is still valid by far. */
const LAST_START = 60_000;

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
  const { id = timedId(), maxAnswer = MAX_ANSWER } = options;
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
    return await answerText(response, maxAnswer);
  } catch (error) {
    if (error instanceof ConnectorFailure) throw error;
    throw new ConnectorFailure("UNREACHABLE", undefined, { cause: error });
  }
}

/** After these, the same request again can work. It never does a write twice. */
const REPEATABLE = [
  "UNREACHABLE",
  "INTERNAL",
  "CHECKSUM_MISMATCH",
  "CPU_LIMIT",
  "UNKNOWN",
];

/** After these, a write may have happened. */
const UNSURE = [
  "UNREACHABLE",
  "INTERNAL",
  "CPU_LIMIT",
  "UNKNOWN",
  "ANSWER_TOO_LARGE",
];
/** These say what happened to a write, whatever an earlier try said. */
const SURE = ["ALREADY_APPLIED", "DATABASE_ERROR", "TRANSFER_INCOMPLETE"];

/** ConnectorClient sends requests to one connection, and repeats lost ones. */
export class ConnectorClient {
  /**
   * `access` finds the connector, and looks again when `fresh` is set. The
   * database must hold the ID `storage`.
   */
  constructor(
    private readonly access: (fresh: boolean) => Promise<ConnectorAccess>,
    readonly storage: string,
  ) {}

  /**
   * call returns the text of the answer. All tries have one ID, so when it fails
   * with ALREADY_APPLIED, an earlier try had worked without an answer. A caller
   * must not call again for the same write: that would be a new ID.
   *
   * A write that fails with UNKNOWN may have happened. With any other code, it
   * surely did not.
   */
  async call(
    method: string,
    path: string,
    body = "",
    options: CallOptions = {},
  ): Promise<string> {
    const start = Date.now();
    const isWrite = path === "/v1/write";
    const pauses = isWrite ? WRITE_PAUSES : PAUSES;
    let unsure = false;
    /** What to throw instead of `error`, which can be from our own database. */
    const outcome = (error: unknown) =>
      unsure
        ? new ConnectorFailure("UNKNOWN", undefined, { cause: error })
        : error;
    const id = options.id ?? timedId();
    let access = await this.access(false);
    for (let tries = 0; ; tries++) {
      try {
        return await sendOnce(access, method, path, body, { ...options, id });
      } catch (error) {
        if (!(error instanceof ConnectorFailure)) throw outcome(error);
        if (SURE.includes(error.code)) throw error;
        unsure ||= isWrite && UNSURE.includes(error.code);
        const last = tries === pauses.length || Date.now() - start > LAST_START;
        if (last) throw outcome(error);
        // A replaced key has another address, and the old one stops answering.
        const before = access;
        if (error.code === "UNAUTHORIZED" || error.code === "UNREACHABLE") {
          access = await this.access(true).catch((cause: unknown) => {
            throw outcome(cause);
          });
        }
        const moved = access.address !== before.address;
        if (!moved && !REPEATABLE.includes(error.code)) throw outcome(error);
      }
      await new Promise((resolve) => setTimeout(resolve, pauses[tries]));
    }
  }
}
