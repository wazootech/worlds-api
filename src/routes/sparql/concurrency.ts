import { respondError } from "@/lib/error-response";
import type { Context } from "hono";
import type { Env } from "@/env";
import {
  sparqlMaxConcurrent,
  sparqlMaxRows,
  sparqlTimeoutMs,
} from "@/lib/abuse";

/**
 * SPARQL_SLOT_GRACE_MS is how long past its time limit a request may keep its
 * slot. A Worker can drop a request without running its `finally`. The slot of
 * such a request is taken back after this, so it can't block the isolate for
 * good. A client that goes away is not such a case: see `executeSparql`.
 */
export const SPARQL_SLOT_GRACE_MS = 30_000;

/** Slot is what one SPARQL request in this isolate holds. */
type Slot = { takenAt: number };
const slots = new Set<Slot>();

/** SparqlSlot lets one request run. */
export type SparqlSlot = {
  /** The most rows that the request may build. */
  maxRows: number;
  release: () => void;
};

/**
 * takeSparqlSlot takes a slot for a request, or returns undefined when there is
 * none. It never waits: a request in a Worker must not wait on a promise that
 * another request resolves.
 */
export function takeSparqlSlot(env: Env): SparqlSlot | undefined {
  const now = Date.now();
  const lasts = sparqlTimeoutMs(env) + SPARQL_SLOT_GRACE_MS;
  for (const slot of slots) {
    if (now - slot.takenAt >= lasts) slots.delete(slot);
  }
  if (slots.size >= sparqlMaxConcurrent(env)) return undefined;
  const slot: Slot = { takenAt: now };
  slots.add(slot);
  const release = () => void slots.delete(slot);
  return { maxRows: sparqlMaxRows(env), release };
}

/** sparqlSlotsInUse tells how many slots are taken. */
export function sparqlSlotsInUse(): number {
  return slots.size;
}

/** serverBusy answers a request that found every slot taken. */
export function serverBusy(c: Context) {
  c.header("Retry-After", "1");
  return respondError(c, {
    code: "SERVER_BUSY",
    message: "The server is busy. Please try again in a second.",
  });
}
