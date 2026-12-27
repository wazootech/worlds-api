import { respondError } from "@/lib/error-response";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "@/env";
import {
  authorize,
  requireAccess,
  SCOPE_DATA_READ,
  unauthorized,
} from "@/lib/auth";
import { vectorsUnusable } from "@/lib/embeddings/vectors-unusable";
import { factStore } from "@/lib/fact-store";
import { getWorldSdk, resolveWorldDatabase } from "@/lib/world-db";
import { countWorldUsage } from "@/lib/world-usage";
import {
  DEFAULT_EXPORT_LIMIT,
  EXPORT_FORMATS,
  type ExportFormat,
} from "./constants";
import { streamedBody, wholeBody } from "./export-body";
import { exportETag, matchesETag } from "./export-etag";
import {
  type ExportPage,
  type ExportPageRequest,
  namedGraphIn,
  readExportPage,
} from "./export-page";
import { exportRoute } from "./export-route";
import { textStream } from "./export-stream";
import { factsWithVectors, vectorsMissing } from "./export-vectors";
import { lacksDerivedColumn, statedFactsUnknown } from "./stated-facts";

export function registerExport(app: OpenAPIHono<{ Bindings: Env }>) {
  app.openapi(exportRoute, async (c) => {
    const env = c.env as unknown as Env;
    const worldId = c.req.param("worldId");
    const auth = await authorize(c.req.raw, env);
    const query = c.req.valid("query");

    if (!auth.admin && !auth.namespace) return unauthorized();

    const ref = await resolveWorldDatabase(env, worldId);
    if (!ref) {
      return respondError(c, {
        code: "NOT_FOUND",
        message: "World database not found",
      });
    }

    const accessErr = requireAccess(
      auth,
      ref.namespace,
      worldId,
      SCOPE_DATA_READ,
    );
    if (accessErr) return accessErr;
    countWorldUsage(c, worldId, { requests: 1 });

    const fmt = query.format ?? "application/json";
    // JSON and text chunks have always paged by default. Serialized RDF
    // formats return the whole world when no limit is given, as they did
    // before #103, so existing full-file exports (the console's download)
    // keep working; an explicit limit pages them like every other format.
    const pagesByDefault = fmt === "application/json" || fmt === "text/plain";
    const limit =
      query.limit !== undefined
        ? Number(query.limit)
        : pagesByDefault
          ? DEFAULT_EXPORT_LIMIT
          : Number.MAX_SAFE_INTEGER;
    const offset = Number(query.offset ?? "0");
    if (!Number.isInteger(limit) || limit < 1) {
      return respondError(c, {
        code: "INVALID_ARGUMENT",
        message: "limit must be a positive integer",
      });
    }
    if (!Number.isInteger(offset) || offset < 0) {
      return respondError(c, {
        code: "INVALID_ARGUMENT",
        message: "offset must be a non-negative integer",
      });
    }
    if (!EXPORT_FORMATS.includes(fmt as ExportFormat)) {
      return respondError(c, {
        code: "UNSUPPORTED_FORMAT",
        message: `Export format '${fmt}' is not supported. Use ${EXPORT_FORMATS.map((f) => `'${f}'`).join(", ")}.`,
      });
    }

    const vectors = query.vectors === "true";
    if (vectors && fmt !== "application/n-quads") {
      return respondError(c, {
        code: "UNSUPPORTED_FORMAT",
        message: `Only 'application/n-quads' can hold vectors, not '${fmt}'.`,
      });
    }

    // The SDK creates the data-plane tables when they are missing.
    await getWorldSdk(env, ref);
    const { db } = factStore(env, ref);
    const missing = vectors && (await vectorsMissing(env, db, ref));
    if (missing) {
      return respondError(c, vectorsUnusable(missing));
    }
    const request: ExportPageRequest = {
      worldId,
      format: fmt as ExportFormat,
      offset,
      limit,
      statedOnly: query.includeInferred !== "true",
    };
    // Read before the facts, so that a write meanwhile makes it too old, never
    // too new. A reindex changes the vectors, but not the world's version.
    const etag = vectors ? undefined : await exportETag(env, ref, request);
    if (etag && matchesETag(c.req.header("If-None-Match"), etag)) {
      return c.body(null, 304, { ETag: etag });
    }
    let page: ExportPage;
    try {
      page = await readExportPage(db, request);
    } catch (error) {
      if (!lacksDerivedColumn(error)) throw error;
      return respondError(c, statedFactsUnknown);
    }
    if (fmt === "application/n-triples") {
      // Leaving out the graph names would merge the graphs without a word.
      const graph = await namedGraphIn(db, page);
      if (graph !== undefined) {
        return respondError(c, {
          code: "UNSUPPORTED_FORMAT",
          message: `N-Triples can't hold named graphs, and this export has facts in one (${graph}). Imported text is always in one. Use 'application/n-quads' or 'application/trig' instead.`,
        });
      }
    }
    const count = (quads: number) =>
      countWorldUsage(c, worldId, { quadsExported: quads });
    if (!page.rest && !vectors) count(page.first.length);
    const body = vectors
      ? textStream(factsWithVectors(db, page, ref, count))
      : page.rest
        ? streamedBody(db, page, count)
        : wholeBody(page);
    // Every format honors limit/offset the same way (#103). X-Next-Offset is
    // set whenever more data remains, so serialized formats (whose bodies
    // cannot carry a JSON field) signal it too.
    return c.body(body, 200, {
      "Content-Type": fmt,
      ...(etag && { ETag: etag }),
      ...(page.nextOffset !== undefined && {
        "X-Next-Offset": String(page.nextOffset),
      }),
    });
  });
}
