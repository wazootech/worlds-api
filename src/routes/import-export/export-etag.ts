import type { Env } from "@/env";
import { sha256Hex } from "@/lib/crypto";
import type { WorldPlace } from "@/lib/fact-store";
import { currentRevision } from "@/lib/world-revision";
import type { ExportPageRequest } from "./export-page";

/** Raise it when the same facts are written differently than before. */
const BODY_VERSION = 1;

/**
 * exportETag names what an export holds: a version of the world and the options
 * that change the body. It is weak, because a write during the export can put a
 * part of itself in the body. A weak one is also never valid in If-Match.
 */
export async function exportETag(
  env: Env,
  world: WorldPlace,
  { worldId, format, offset, limit, statedOnly }: ExportPageRequest,
): Promise<string | undefined> {
  const revision = await currentRevision(env, world);
  if (revision === undefined) return undefined;
  const options = [format, offset, limit, statedOnly];
  const named = JSON.stringify([BODY_VERSION, worldId, revision, ...options]);
  return `W/"${await sha256Hex(named)}"`;
}

/**
 * matchesETag says whether an If-None-Match header has this ETag. The header can
 * be `*` or a list, and a proxy may have added or removed a `W/`.
 */
export function matchesETag(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  return header.trim() === "*" || header.includes(etag.replace("W/", ""));
}
