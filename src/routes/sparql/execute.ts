import { respondError } from "@/lib/error-response";
import type { Context } from "hono";
import type { Env } from "@/env";
import {
  sparqlMaxResponseBytes,
  sparqlMaxResults,
  sparqlTimeoutMs,
} from "@/lib/abuse";
import {
  concurrentWriteResponse,
  isConcurrentWriteError,
} from "@/lib/concurrent-writes";
import {
  embeddingFailureOf,
  embeddingFailureResponse,
} from "@/lib/embeddings/failure";
import {
  inferenceFailureResponse,
  isInferenceSizeGuard,
} from "@/lib/inference-failure";
import {
  databaseUnavailable,
  WorldDatabaseUnavailableError,
} from "@/lib/fact-store/unavailable";
import { isDatabaseError } from "@/lib/database-error";
import { restartWindowedPass } from "@/lib/embeddings/store";
import type { WorldPlace } from "@/lib/fact-store";
import type { WriteProvenance } from "@/lib/provenance";
import type { getWorldSdk } from "@/lib/world-db";
import { respond } from "@/lib/respond";
import { isShaclError, shaclFailureResponse } from "@/lib/shacl-failure";
import { isStorageLimitError, storageLimitResponse } from "@/lib/world-storage";
import { warningFields } from "@/lib/shacl-warnings";
import {
  materializeBindings,
  SPARQL_TIMEOUT_MESSAGE,
  tooLargeMessage,
  TRUNCATED_HEADER,
} from "./helpers";
import { reconcileAfterUpdate } from "./reconcile";
import { ResponseSize } from "./response-size";
import { serverBusy, type SparqlSlot, takeSparqlSlot } from "./concurrency";

type Client = Awaited<ReturnType<typeof getWorldSdk>>;

/** SparqlUpdate marks a request that writes. */
export type SparqlUpdate = { provenance?: WriteProvenance };

/**
 * finishWithoutClient lets work go on when the client goes away. Cloudflare
 * drops a request then, and doesn't even run its `finally`.
 */
export function finishWithoutClient(c: Context, work: Promise<unknown>): void {
  const settled = work.then(
    () => undefined,
    () => undefined,
  );
  try {
    c.executionCtx.waitUntil(settled);
  } catch {
    // Hono throws when there is no execution context, as on Node and Bun.
    // Nothing drops the request there.
  }
}

/**
 * executeSparql runs a request when this isolate has a slot for it, and
 * answers 503 at once when it has none. The slot is held until the response
 * body is built, because that is when the request's memory is let go. A world
 * in a connected account has a slot of its connection, apart from all others.
 *
 * A query stops when its client goes away. An update goes on: stopping after
 * its write would skip removing the vectors of deleted text.
 */
export async function executeSparql(
  c: Context,
  env: Env,
  client: Client,
  world: WorldPlace,
  query: string,
  update?: SparqlUpdate,
) {
  const slot = takeSparqlSlot(env, world);
  if (!slot) return serverBusy(c);
  const run = runSparql(c, env, client, world, query, slot, update);
  const response = run.finally(slot.release);
  if (update) finishWithoutClient(c, response);
  return response;
}

async function runSparql(
  c: Context,
  env: Env,
  client: Client,
  world: WorldPlace,
  query: string,
  slot: SparqlSlot,
  update?: SparqlUpdate,
) {
  try {
    const result = await client.sparql({
      query: query,
      ...(!update && { signal: c.req.raw.signal }),
      timeoutMs: sparqlTimeoutMs(env),
      maxRows: slot.maxRows,
      ...(update?.provenance && { provenance: update.provenance }),
    });
    if (result.kind === "select") {
      // Only a SELECT is measured: it wrote nothing, so refusing it here can't
      // hide a write. An update answers without rows.
      const size = new ResponseSize(sparqlMaxResponseBytes(env));
      size.add({
        ...result.data,
        results: { ...result.data.results, bindings: [] },
      });
      const { rows, cut } = await materializeBindings(
        result.data.results.bindings,
        sparqlMaxResults(env),
        size,
      );
      if (cut) c.header(TRUNCATED_HEADER, "true");
      return respond(c, {
        ...result.data,
        results: { ...result.data.results, bindings: rows },
      });
    }
    if (result.kind === "ask") {
      return respond(c, result.data);
    }
    if (result.kind === "void") {
      slot.engineDone();
      // The engine deletes quads but leaves their chunk rows, and with
      // them the vectors whose Vectorize metadata carries the removed
      // text. Remove those vectors (and the orphaned chunk rows) now;
      // failures are reported and fail safe by marking the world stale.
      await restartWindowedPass(env, world.worldId).catch(() => {});
      const vectorCleanup = await reconcileAfterUpdate(env, world);
      return respond(c, {
        ok: true,
        ...(vectorCleanup && { vectorCleanup }),
        ...(await warningFields(c, result)),
      });
    }
    return respondError(c, {
      code: "UNSUPPORTED_QUERY_KIND",
      message:
        "Unsupported SPARQL result. Use a SELECT, ASK, or SPARQL UPDATE query.",
    });
  } catch (error) {
    if (c.req.raw.signal.aborted) {
      return c.body(null);
    }
    if (error instanceof Error && error.message === SPARQL_TIMEOUT_MESSAGE) {
      return respondError(c, {
        code: "QUERY_TIMEOUT",
        message: SPARQL_TIMEOUT_MESSAGE,
      });
    }
    const tooLarge = tooLargeMessage(error);
    if (tooLarge !== undefined) {
      return respondError(c, { code: "QUERY_TOO_LARGE", message: tooLarge });
    }
    // An UPDATE whose embedder threw wrote nothing. Report the embedding failure.
    const embedding = embeddingFailureOf(error);
    if (embedding) return embeddingFailureResponse(c, embedding);
    if (isShaclError(error)) return shaclFailureResponse(c, error);
    if (isStorageLimitError(error)) return storageLimitResponse(c);
    if (isConcurrentWriteError(error)) return concurrentWriteResponse(c);
    if (isInferenceSizeGuard(error)) return inferenceFailureResponse(c, error);
    if (databaseUnavailable(error)?.reason === "tooLarge") {
      throw new WorldDatabaseUnavailableError("queryTooLarge", {
        cause: error,
      });
    }
    if (isDatabaseError(error) || databaseUnavailable(error)) throw error;
    return respondError(c, {
      code: "INVALID_ARGUMENT",
      message: error instanceof Error ? error.message : "Invalid SPARQL query",
    });
  }
}
