import { ConnectorFailure } from "./answer";
import { Reading } from "./memory";
import { type CallOptions, type ConnectorAccess, sendOnce } from "./send";
import { timedId } from "./signing";

/** The pauses before the next tries. */
const PAUSES = [200, 1_000];
/** After a write without a clear answer, only its own ID can tell what happened. */
const WRITE_PAUSES = [...PAUSES, 3_000, 8_000];
/** No try starts later than this, so a write's ID is still valid by far. */
const LAST_START = 60_000;

/**
 * Room for a write's answer, taken before it is sent. A write whose answer has no
 * room would have happened, and its user would not know.
 */
const WRITE_ANSWER = 1_000_000;

/** After these, the same request again can work. It never does a write twice. */
const REPEATABLE = [
  "UNREACHABLE",
  "INTERNAL",
  "CHECKSUM_MISMATCH",
  "CPU_LIMIT",
  "UNKNOWN",
  "BUSY",
];

/** After these, a write may have happened. */
const UNSURE = [
  "UNREACHABLE",
  "INTERNAL",
  "CPU_LIMIT",
  "UNKNOWN",
  "ANSWER_TOO_LARGE",
  "BUSY",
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
    const id = options.id ?? timedId();
    // Without one of the caller, it counts until this request has its answer.
    const own = options.reading ? undefined : new Reading(this.storage);
    const all = { ...options, id, reading: options.reading ?? own };
    try {
      const text = await this.tryAll(method, path, body, all, own);
      own?.close(true);
      return text;
    } finally {
      own?.close(false);
    }
  }

  /** Sends the request until it has an answer, or can't be repeated. */
  private async tryAll(
    method: string,
    path: string,
    body: string,
    options: CallOptions,
    own?: Reading,
  ): Promise<string> {
    const start = Date.now();
    const isWrite = path === "/v1/write";
    const pauses = isWrite ? WRITE_PAUSES : PAUSES;
    let unsure = false;
    /** What to throw instead of `error`, which can be from our own database. */
    const outcome = (error: unknown) =>
      unsure
        ? new ConnectorFailure("UNKNOWN", undefined, {
            cause: error,
            limit: error instanceof ConnectorFailure ? error.limit : undefined,
          })
        : error;
    let access = await this.access(false);
    for (let tries = 0; ; tries++) {
      let sent = false;
      try {
        if (isWrite) own?.reserve(WRITE_ANSWER);
        sent = true;
        return await sendOnce(access, method, path, body, options);
      } catch (error) {
        if (!(error instanceof ConnectorFailure)) throw outcome(error);
        if (SURE.includes(error.code)) throw error;
        unsure ||= isWrite && sent && UNSURE.includes(error.code);
        const last = tries === pauses.length || Date.now() - start > LAST_START;
        const splits = options.splits && error.code === "CPU_LIMIT";
        // The next try would reach the same limit.
        if (last || error.limit || splits) throw outcome(error);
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
