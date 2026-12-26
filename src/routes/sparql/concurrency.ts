import { respondError } from "@/lib/error-response";
import type { Context } from "hono";
import type { Env } from "@/env";
import {
  sparqlMaxConcurrent,
  sparqlMaxRows,
  sparqlTimeoutMs,
} from "@/lib/abuse";
import { reserveQuery } from "@/lib/connector/memory";
import type { WorldPlace } from "@/lib/fact-store";

/**
 * SPARQL_SLOT_GRACE_MS is how long past its time limit a request may keep its
 * slot. A Worker can drop a request without running its `finally`. The slot of
 * such a request is taken back after this, so it can't block the isolate for
 * good. A client that goes away is not such a case: see `executeSparql`.
 */
export const SPARQL_SLOT_GRACE_MS = 30_000;

/**
 * CONNECTED limits the requests on worlds in connected Cloudflare accounts,
 * which wait for those accounts. Each connection runs one, and an isolate
 * `atOnce`. Their memory is part of what all answers of connected accounts
 * share, so next to an ordinary request it adds nothing. For two of them to fit
 * there, each may build fewer rows than an ordinary one.
 */
export const CONNECTED = { atOnce: 2, maxRows: 30_000 } as const;

/** queryBytes is the most that the engine keeps with that limit of rows. */
const queryBytes = (maxRows: number) => 2 ** 20 + 640 * maxRows;

/** Slot is what one SPARQL request in this isolate holds. */
type Slot = {
  takenAt: number;
  /** The connection of its world. Absent for a world in our own database. */
  connection?: string;
  /** False once only the vectors of an update are left to clean up. */
  inEngine: boolean;
};
const slots = new Set<Slot>();

/** SparqlSlot lets one request run. */
export type SparqlSlot = {
  /** The most rows that the request may build. */
  maxRows: number;
  /**
   * engineDone lets another connection run while a connected account cleans up
   * its vectors. The connection itself stays busy until `release`.
   */
  engineDone: () => void;
  release: () => void;
};

/**
 * takeSparqlSlot takes a slot for a request on that world, or returns undefined
 * when it has none. It never waits: a request in a Worker must not wait on a
 * promise that another request resolves.
 */
export function takeSparqlSlot(
  env: Env,
  { database }: WorldPlace,
): SparqlSlot | undefined {
  const now = Date.now();
  const lasts = sparqlTimeoutMs(env) + SPARQL_SLOT_GRACE_MS;
  for (const slot of slots) {
    if (now - slot.takenAt >= lasts) slots.delete(slot);
  }
  const slot: Slot = { takenAt: now, connection: database?.id, inEngine: true };
  const release = () => void slots.delete(slot);
  const running = [...slots];
  if (!database) {
    const ordinary = running.filter(({ connection }) => !connection);
    if (ordinary.length >= sparqlMaxConcurrent(env)) return undefined;
    slots.add(slot);
    return { maxRows: sparqlMaxRows(env), engineDone: () => {}, release };
  }
  const connected = running.filter(({ connection }) => connection);
  if (
    connected.some(({ connection }) => connection === database.id) ||
    connected.filter(({ inEngine }) => inEngine).length >= CONNECTED.atOnce
  ) {
    return undefined;
  }
  const maxRows = Math.min(sparqlMaxRows(env), CONNECTED.maxRows);
  const giveBack = reserveQuery(database.storageId, queryBytes(maxRows), lasts);
  if (!giveBack) return undefined;
  slots.add(slot);
  const engineDone = () => {
    slot.inEngine = false;
    giveBack();
  };
  return {
    maxRows,
    engineDone,
    release: () => {
      engineDone();
      release();
    },
  };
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
    message:
      "The server is busy with other SPARQL requests. Please try again in a second.",
  });
}
