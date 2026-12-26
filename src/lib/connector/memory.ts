import { AsyncLocalStorage } from "node:async_hooks";
import { ConnectorFailure } from "./answer";

/**
 * An isolate has 128 MB for all requests that run in it, and users decide what
 * their connectors answer. So all answers together get this many estimated
 * bytes. One connection can take what then stays free for others: half of it
 * when it is alone, and less when others read much. So there is always room.
 * What a SPARQL request on a connected world may build counts here as well.
 */
const ISOLATE = 64_000_000;
/** A request that the Worker dropped can't say so. Its share ends after this. */
const LOST = 120_000;
/** A reservation without its bytes ends after this, so nobody waits for it. */
const RESERVED = 5_000;

/** What one request, or one result outside of a request, takes. */
type Share = {
  storage: string;
  /** What is being read now. */
  readings: Set<Reading>;
  /** All results that were read. The engine keeps them until the request ends. */
  held: number;
  /** Most that a running SPARQL request keeps, with the results it read. */
  query?: { bytes: number; until: number };
  usedAt: number;
};
type Request = { shares: Map<string, Share>; ended: boolean };

const shares = new Set<Share>();
const requests = new AsyncLocalStorage<Request>();

/** withinRequest runs one request, and gives back its memory at the end. */
export async function withinRequest<T>(run: () => Promise<T>): Promise<T> {
  const request: Request = { shares: new Map(), ended: false };
  try {
    return await requests.run(request, run);
  } finally {
    // A streamed answer goes on, and then counts only what it reads.
    request.ended = true;
    for (const share of request.shares.values()) release(share);
  }
}

function release(share: Share) {
  share.held = 0;
  if (share.readings.size === 0 && !share.query) shares.delete(share);
}

/** shareOf returns what a request, if there is one, takes from a connection. */
function shareOf(request: Request | undefined, storage: string): Share {
  const share = request?.shares.get(storage) ?? {
    storage,
    readings: new Set(),
    held: 0,
    usedAt: Date.now(),
  };
  if (!request?.ended) request?.shares.set(storage, share);
  return share;
}

const reserved = ({ query }: Share) =>
  query && Date.now() < query.until ? query.bytes : 0;

function sizeOfShare(share: Share): number {
  let sum = share.held;
  for (const reading of share.readings) sum += reading.room();
  return Math.max(sum, reserved(share));
}

/**
 * What all shares take, or those of one connection. There, what its query
 * reserved doesn't count, so that its other requests still have room.
 */
function taken(storage?: string): number {
  let sum = 0;
  for (const share of shares) {
    if (Date.now() - share.usedAt > LOST) shares.delete(share);
    else if (storage === undefined) sum += sizeOfShare(share);
    else if (share.storage === storage) {
      sum += sizeOfShare(share) - reserved(share);
    }
  }
  return sum;
}

/**
 * reserveQuery takes the room of a SPARQL request before it runs, for at most
 * `ms`, and returns what gives it back, or undefined when there is no room.
 */
export function reserveQuery(storage: string, bytes: number, ms: number) {
  if (taken() + bytes > ISOLATE) return undefined;
  const request = requests.getStore();
  const share = shareOf(request, storage);
  share.usedAt = Date.now();
  share.query = { bytes, until: share.usedAt + ms };
  shares.add(share);
  return () => {
    share.query = undefined;
    if (!request || request.ended) release(share);
  };
}

/** Reading is the memory that one result takes while it is read. */
export class Reading {
  private readonly request = requests.getStore();
  private readonly share: Share;
  private size = 0;
  /** The part of it that is only needed until the rows are made. */
  private passing = 0;
  private reserved = 0;
  private reservedAt = 0;
  private closed = false;

  constructor(storage: string) {
    this.share = shareOf(this.request, storage);
  }

  /** room is what it takes, with what is reserved for it. */
  room(): number {
    const valid = Date.now() - this.reservedAt <= RESERVED;
    return valid ? Math.max(this.size, this.reserved) : this.size;
  }

  /**
   * reserve takes the room of a long result before it is read. Otherwise several
   * could each get a part of the room, and none of them could finish.
   */
  reserve(bytes: number) {
    this.grow(() => {
      this.reserved = bytes;
      this.reservedAt = Date.now();
    });
  }

  /** add counts more bytes, or fails when there is no room for them. */
  add(bytes: number) {
    this.grow(() => {
      this.size += bytes;
    });
  }

  private grow(change: () => void) {
    // Another request for the same result has failed, so this one ends as well.
    if (this.closed) throw new ConnectorFailure("ANSWER_TOO_LARGE");
    const { share, size, reserved } = this;
    shares.add(share);
    share.readings.add(this);
    share.usedAt = Date.now();
    const before = sizeOfShare(share);
    change();
    if (sizeOfShare(share) <= before) return;
    const tooLarge = sizeOfShare(share) > ISOLATE / 2;
    if (tooLarge || taken(share.storage) > ISOLATE - taken()) {
      Object.assign(this, { size, reserved });
      throw new ConnectorFailure(tooLarge ? "ANSWER_TOO_LARGE" : "BUSY");
    }
  }

  /** passes says how much of what was added is gone once the rows are made. */
  passes(bytes: number) {
    this.passing += bytes;
  }

  /** remove gives back what one failed answer added, for the next try. */
  remove(bytes: number) {
    this.size -= bytes;
  }

  /** close ends the result. Its rows count until the request ends, if `used`. */
  close(used: boolean) {
    if (this.closed) return;
    this.closed = true;
    const { share } = this;
    share.readings.delete(this);
    if (used) share.held += this.size - this.passing;
    if (!this.request || this.request.ended) release(share);
  }
}
