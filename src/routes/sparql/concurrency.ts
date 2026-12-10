import type { Context } from "hono";
import { respond } from "../../lib/respond";

/**
 * SPARQL_SLOT_GRACE_MS is how long past its time limit a request may keep its
 * slot. A Worker can drop a request without running its `finally`, for
 * instance when the client goes away during I/O; the slot of such a request is
 * taken back after this, so it can't block the isolate for good.
 */
export const SPARQL_SLOT_GRACE_MS = 30_000;

/** slots holds when each SPARQL request in this isolate took its slot. */
const slots = new Map<symbol, number>();

/**
 * takeSparqlSlot takes one of `limit` slots and returns the function that frees
 * it, or undefined when all are taken. It never waits: a request in a Worker
 * must not wait on a promise that another request resolves.
 */
export function takeSparqlSlot(
  limit: number,
  timeoutMs: number,
): (() => void) | undefined {
  const now = Date.now();
  for (const [slot, takenAt] of slots) {
    if (now - takenAt >= timeoutMs + SPARQL_SLOT_GRACE_MS) slots.delete(slot);
  }
  if (slots.size >= limit) return undefined;
  const slot = Symbol("sparql");
  slots.set(slot, now);
  return () => {
    slots.delete(slot);
  };
}

/** sparqlSlotsInUse tells how many slots are taken. */
export function sparqlSlotsInUse(): number {
  return slots.size;
}

/** serverBusy answers a request that found every slot taken. */
export function serverBusy(c: Context) {
  c.header("Retry-After", "1");
  return respond(
    c,
    {
      error: {
        code: "SERVER_BUSY",
        message:
          "The server is busy with other SPARQL requests. Please try again in a second.",
      },
    },
    503,
  );
}
