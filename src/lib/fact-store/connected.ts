import type { Env } from "@/env";
import type { FactStore } from "./types";
import { WorldDatabaseUnavailableError } from "./unavailable";

/**
 * openConnectedStore returns the store of a connected database. Nothing can
 * connect one yet: the driver comes with worlds-api#334, and must
 *
 * - make no request until a statement runs, since this can't wait for one;
 * - return the same `db` object for a database while its key and address stay
 *   the same, because the engine remembers under it that setup is done;
 * - run a `batch` of any size whole or not at all, and report `meta.changes`;
 * - keep D1's error texts, which the engine reads;
 * - throw WorldDatabaseUnavailableError("unreachable") when it gets no answer,
 *   and ("lost") when the database itself is gone.
 */
export function openConnectedStore(_env: Env, _databaseId: string): FactStore {
  throw new WorldDatabaseUnavailableError("unreachable");
}
