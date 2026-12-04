import type { Context } from "hono";
import type { Env } from "../../env";
import { sparqlMaxResults, sparqlTimeoutMs } from "../../lib/abuse";
import {
  concurrentWriteResponse,
  isConcurrentWriteError,
} from "../../lib/concurrent-writes";
import {
  embeddingFailureOf,
  embeddingFailureResponse,
} from "../../lib/embeddings/failure";
import { restartWindowedPass } from "../../lib/embeddings/store";
import type { WriteProvenance } from "../../lib/provenance";
import type { getWorldSdk } from "../../lib/world-db";
import { respond } from "../../lib/respond";
import { isShaclError, shaclFailureResponse } from "../../lib/shacl-failure";
import { materializeBindings, SPARQL_TIMEOUT_MESSAGE } from "./helpers";
import { reconcileAfterUpdate } from "./reconcile";

export async function executeSparql(
  c: Context,
  env: Env,
  client: Awaited<ReturnType<typeof getWorldSdk>>,
  worldId: string,
  query: string,
  provenance?: WriteProvenance,
) {
  try {
    const result = await client.sparql({
      query: query,
      signal: c.req.raw.signal,
      timeoutMs: sparqlTimeoutMs(env),
      ...(provenance && { provenance }),
    });
    if (result.kind === "select") {
      const data = {
        ...result.data,
        results: {
          ...result.data.results,
          bindings: await materializeBindings(
            result.data.results.bindings,
            sparqlMaxResults(env),
          ),
        },
      };
      return respond(c, data);
    }
    if (result.kind === "ask") {
      return respond(c, result.data);
    }
    if (result.kind === "void") {
      // The engine deletes quads but leaves their chunk rows, and with
      // them the vectors whose Vectorize metadata carries the removed
      // text. Remove those vectors (and the orphaned chunk rows) now;
      // failures are reported and fail safe by marking the world stale.
      await restartWindowedPass(env, worldId).catch(() => {});
      const vectorCleanup = await reconcileAfterUpdate(env, worldId);
      return respond(c, {
        ok: true,
        ...(vectorCleanup && { vectorCleanup }),
      });
    }
    return respond(
      c,
      {
        error: {
          code: "UNSUPPORTED_QUERY_KIND",
          message:
            "Unsupported SPARQL result. Use a SELECT, ASK, or SPARQL UPDATE query.",
        },
      },
      400,
    );
  } catch (error) {
    if (c.req.raw.signal.aborted) {
      return c.body(null);
    }
    if (error instanceof Error && error.message === SPARQL_TIMEOUT_MESSAGE) {
      return respond(
        c,
        {
          error: {
            code: "QUERY_TIMEOUT",
            message: SPARQL_TIMEOUT_MESSAGE,
          },
        },
        400,
      );
    }
    // An UPDATE whose embedder threw wrote nothing: a retryable 502, not a
    // client error.
    const embedding = embeddingFailureOf(error);
    if (embedding) return embeddingFailureResponse(c, embedding);
    if (isShaclError(error)) return shaclFailureResponse(c, error);
    if (isConcurrentWriteError(error)) return concurrentWriteResponse(c);
    return respond(
      c,
      {
        error: {
          code: "INVALID_ARGUMENT",
          message:
            error instanceof Error ? error.message : "Invalid SPARQL query",
        },
      },
      400,
    );
  }
}
