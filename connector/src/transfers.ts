import { ConnectorError } from "./errors";
import { runBatch } from "./tables";
import { isCurrent, timeOf, TRANSFER_LIFE } from "./timed-id";

/** Transfer says which pieces a write needs. */
export interface Transfer {
  id: string;
  pieces: number;
  /** False once its hour is over. Its pieces can't be used then. */
  current: boolean;
}

function readTransferId(id: unknown): Pick<Transfer, "id" | "current"> {
  const time = timeOf(id);
  if (time === undefined) {
    throw new ConnectorError("INVALID_REQUEST", "Not a transfer ID");
  }
  const current = isCurrent(time, TRANSFER_LIFE, Date.now());
  return { id: id as string, current };
}

/** transferOf reads the optional transfer of a write. */
export function transferOf(value: unknown): Transfer | undefined {
  if (value === undefined) return undefined;
  const { id, pieces } = (value ?? {}) as Record<string, unknown>;
  if (typeof pieces !== "number" || !Number.isInteger(pieces) || pieces < 1) {
    throw new ConnectorError("INVALID_REQUEST", "Not a number of pieces");
  }
  return { ...readTransferId(id), pieces };
}

/**
 * storePiece keeps one piece as it came. The same piece again changes nothing,
 * and another one never replaces it.
 */
export async function storePiece(
  db: D1Database,
  id: string,
  number: number,
  piece: { checksum: string; body: string },
): Promise<Response> {
  const { id: transfer, current } = readTransferId(id);
  if (!current) {
    throw new ConnectorError("TRANSFER_INCOMPLETE", "The transfer expired");
  }
  const [, stored] = await runBatch(db, [
    db
      .prepare(
        `INSERT INTO wazoo_pieces (transfer, number, checksum, body)
         VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .bind(transfer, number, piece.checksum, piece.body),
    db
      .prepare(
        "SELECT checksum FROM wazoo_pieces WHERE transfer = ? AND number = ?",
      )
      .bind(transfer, number),
  ]);
  const [row] = stored.results as Array<{ checksum: string }>;
  if (row.checksum !== piece.checksum) {
    throw new ConnectorError("PIECE_CONFLICT", "Another piece has this number");
  }
  return Response.json({ stored: true });
}
