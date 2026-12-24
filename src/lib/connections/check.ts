import type { Env } from "@/env";
import { ConnectorFailure } from "@/lib/connector/answer";
import { askConnector, checkOf } from "./ask";
import { ConnectionError } from "./errors";
import { markFound, markLost } from "./lost";
import {
  type CheckCode,
  type ConnectionCheck,
  type ConnectionRow,
  findConnection,
} from "./view";

/**
 * codeOf says why a check failed. A connector that answers, but can't say what
 * its database did, has most likely lost it: D1 fails like that for a database
 * that was deleted. A disruption of D1 looks the same.
 */
function codeOf({ code, cause }: ConnectionError): CheckCode {
  const answered =
    cause instanceof ConnectorFailure &&
    (cause.code === "UNKNOWN" || cause.code === "INTERNAL");
  return code === "CONNECTOR_UNREACHABLE" && answered
    ? "DATABASE_UNREACHABLE"
    : code;
}

/** checkConnection asks the connector in use, and remembers a lost database. */
export async function checkConnection(
  env: Env,
  namespace: string,
  id: string,
): Promise<{ row: ConnectionRow; check?: ConnectionCheck }> {
  const row = await findConnection(env, namespace, id);
  if (!row.address || row.state === "disconnected") return { row };
  try {
    const { probe, status } = await askConnector(env, id, row.address);
    const owner = await probe.owner();
    if (owner !== row.storage_id) {
      const code = owner ? "DATABASE_MISMATCH" : "DATABASE_LOST";
      await markLost(env, row);
      return { row, check: { ok: false, code } };
    }
    const objects = await probe.foreign();
    // The user restored it.
    if (row.state === "lost") {
      await markFound(env, id, row.storage_id, objects);
    }
    return { row, check: checkOf(status, objects) };
  } catch (error) {
    if (!(error instanceof ConnectionError)) throw error;
    return { row, check: { ok: false, code: codeOf(error) } };
  }
}
