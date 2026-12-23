import type { Env } from "@/env";
import { connectorAccess } from "@/lib/connections/access";
import { ConnectorClient } from "@/lib/connector/client";
import { connectorDatabase } from "@/lib/connector/database";
import { connectorVectors } from "@/lib/connector/vectors";
import type { FactStore } from "./types";

/** The stores of this isolate, under our own database and by both IDs. */
const stores = new WeakMap<object, Map<string, FactStore>>();

/**
 * openConnectedStore returns the store of a connected database. It makes no
 * request until a statement runs. It always returns the same one, also after its
 * key was replaced, because the engine remembers under `db` that setup is done.
 *
 * When there is no answer, its methods throw WorldDatabaseUnavailableError.
 */
export function openConnectedStore(
  env: Env,
  databaseId: string,
  storageId: string,
): FactStore {
  const known = stores.get(env.DB) ?? new Map<string, FactStore>();
  stores.set(env.DB, known);
  const name = JSON.stringify([databaseId, storageId]);
  let store = known.get(name);
  if (!store) {
    const client = new ConnectorClient(
      connectorAccess(env, databaseId),
      storageId,
    );
    store = {
      db: connectorDatabase(client),
      vectorize: connectorVectors(client),
    };
    known.set(name, store);
  }
  return store;
}
