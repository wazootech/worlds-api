import type { Env } from "@/env";
import { getDb, query } from "@/lib/db";
import { ConnectionError, type ConnectionErrorCode } from "./errors";
import { WORKER_FILE } from "./worker-file.gen";

/** ConnectionRow is a connection with its state and its two current keys. */
export type ConnectionRow = {
  connection_id: string;
  namespace: string;
  cloudflare_account_id: string;
  name: string;
  storage_id: string;
  storage_used: number;
  version: string | null;
  vectors: number | null;
  activate_time: string | null;
  state: "pending" | "connected" | "disconnected" | "lost" | "blocked";
  create_time: string;
  address: string | null;
  /** Worlds that are not deleted, and those that are but not purged yet. */
  worlds: number;
  deleted_worlds: number;
  /** JSON list of the worlds that wazoo-api still has to remove. */
  given_up: string;
  /** JSON list of the names of old Workers. */
  old_workers: string;
};

/** WORLDS_OF counts the worlds of a connection that are not deleted. */
export const WORLDS_OF = (id: string) =>
  `(SELECT COUNT(*) FROM worlds WHERE database_id = ${id} AND state != 'deleted')`;

/** GIVEN_UP lists the given-up worlds of a connection that nobody confirmed. */
export const GIVEN_UP = (id: string) =>
  `(SELECT json_group_array(world_id) FROM given_up_worlds WHERE connection_id = ${id})`;

const SELECT = `SELECT c.*, d.state, d.create_time,
    (SELECT address FROM connection_keys WHERE connection_id = c.connection_id AND state = 'active') AS address,
    ${WORLDS_OF("c.connection_id")} AS worlds,
    (SELECT COUNT(*) FROM worlds WHERE database_id = c.connection_id
       AND state = 'deleted' AND purge_status != 'purged') AS deleted_worlds,
    ${GIVEN_UP("c.connection_id")} AS given_up,
    (SELECT json_group_array(worker_name) FROM connection_keys WHERE connection_id = c.connection_id AND state = 'old') AS old_workers
  FROM connections c JOIN connected_databases d ON d.database_id = c.connection_id
  WHERE c.namespace = ?`;

/** listConnections returns a namespace's connections, the oldest first. */
export function listConnections(
  env: Env,
  namespace: string,
): Promise<ConnectionRow[]> {
  const sql = `${SELECT} ORDER BY d.create_time, c.connection_id`;
  return query<ConnectionRow>(getDb(env), sql, [namespace]);
}

/** findConnection returns one connection, and throws if there is none. */
export async function findConnection(
  env: Env,
  namespace: string,
  id: string,
): Promise<ConnectionRow> {
  const sql = `${SELECT} AND c.connection_id = ?`;
  const [row] = await query<ConnectionRow>(getDb(env), sql, [namespace, id]);
  if (!row) throw new ConnectionError("CONNECTION_NOT_FOUND");
  return row;
}

/** CheckCode is why a check failed. The last two are never errors of a request. */
export type CheckCode =
  ConnectionErrorCode | "DATABASE_CHANGED" | "DATABASE_UNREACHABLE";

/** ConnectionCheck is what was found when a connector was just asked. */
export type ConnectionCheck =
  | { ok: true; databaseBytes: number }
  | {
      ok: false;
      code: CheckCode;
      objects?: string[];
    };

const STATES = {
  pending: "prepared",
  connected: "active",
  // Only its `check` says that the database is lost.
  lost: "active",
  blocked: "blocked",
  disconnected: "disconnected",
} as const;

/** connectionView is the connection as the setup API shows it. */
export function connectionView(row: ConnectionRow, check?: ConnectionCheck) {
  return {
    id: row.connection_id,
    state: STATES[row.state],
    cloudflareAccountId: row.cloudflare_account_id,
    ...(row.address && { address: row.address }),
    ...(row.version && { version: row.version }),
    latestVersion: WORKER_FILE.version,
    ...(row.vectors !== null && { vectors: row.vectors === 1 }),
    worlds: Number(row.worlds),
    deletedWorlds: Number(row.deleted_worlds),
    removedWorldIds: JSON.parse(row.given_up) as string[],
    oldWorkers: JSON.parse(row.old_workers) as string[],
    createTime: row.create_time,
    ...(row.activate_time && {
      activateTime: row.activate_time,
      storageId: row.storage_id,
    }),
    ...(check && { check }),
  };
}
