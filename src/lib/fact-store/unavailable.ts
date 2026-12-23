import type { Context } from "hono";
import { respondError } from "@/lib/error-response";
import { type Limit, LIMIT_MESSAGES } from "@/lib/connector/limits";
import { findCause } from "@/lib/find-cause";

const MESSAGES = {
  disconnected:
    "This world is stored in a Cloudflare account that is disconnected. Reconnect the same account to use the world.",
  lost: "The database for this account's worlds is missing from the connected Cloudflare account. Cloudflare can bring back a deleted database within 7 days (cf d1 undelete), and an emptied one with D1 Time Travel. Restore it there, or disconnect the account to create worlds with Wazoo.",
  mismatch:
    "The database in the connected Cloudflare account isn't the one that stores this world. Restore that one there, or disconnect the account to create worlds with Wazoo.",
  blocked:
    "The database of the connected Cloudflare account holds something that Wazoo did not create. Remove it or restore the database, then check the connection again.",
  unreachable:
    "The connected Cloudflare account that stores this world did not answer.",
  limit: "The connected Cloudflare account has reached a limit of Cloudflare.",
  busy: "Wazoo is reading too much from connected Cloudflare accounts at once. Try again in a few seconds.",
  tooLarge:
    "The connected Cloudflare account that stores this world returned more than Wazoo can read at once. Ask for less.",
  queryTooLarge:
    "This request reads more from the connected Cloudflare account than Wazoo can take at once. LIMIT and FILTER don't help: name the subject or the exact object in each pattern, for example with an ID from a search.",
  unknown:
    "The connected Cloudflare account that stores this world did not say whether it did this write. Check the world before you repeat it.",
} as const;

/** WorldDatabaseUnavailableError says that a connected database can't be used. */
export class WorldDatabaseUnavailableError extends Error {
  constructor(
    readonly reason: keyof typeof MESSAGES,
    options?: ErrorOptions & { limit?: Limit },
  ) {
    const limit = options?.limit && LIMIT_MESSAGES[options.limit];
    // An unknown result stays unknown, whatever the reason was.
    const texts = [limit, limit && reason === "limit" ? "" : MESSAGES[reason]];
    super(texts.filter(Boolean).join(" "), options);
    this.name = "WorldDatabaseUnavailableError";
  }
}

/** Finds the error in `error` or its causes, since the engine may wrap it. */
export function databaseUnavailable(
  error: unknown,
): WorldDatabaseUnavailableError | undefined {
  return findCause(error, WorldDatabaseUnavailableError);
}

/** Answers a request for a world whose database can't be used. */
export function databaseUnavailableResponse(
  c: Context,
  { reason, message }: WorldDatabaseUnavailableError,
) {
  // Trying again can't reconnect an account or restore a database, and it can do
  // an unknown write twice.
  return respondError(
    c,
    { code: "SERVICE_UNAVAILABLE", message },
    reason === "unreachable" || reason === "busy",
  );
}
