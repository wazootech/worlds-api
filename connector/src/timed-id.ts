const MINUTE = 60_000;

/** REQUEST_LIFE is how long before and after now a request ID is valid. */
export const REQUEST_LIFE = 5 * MINUTE;
/** TRANSFER_LIFE is how long the pieces of a transfer are kept. */
export const TRANSFER_LIFE = 60 * MINUTE;
/** REQUEST_KEPT is longer than REQUEST_LIFE, so no valid ID is forgotten. */
export const REQUEST_KEPT = REQUEST_LIFE + MINUTE;

/** timeOf reads the time in an ID, or returns undefined when it isn't one. */
export function timeOf(id: unknown): number | undefined {
  return typeof id === "string" && /^\d{13}-[0-9a-f]{32}$/.test(id)
    ? Number(id.slice(0, 13))
    : undefined;
}

/** isCurrent tells whether an ID's time is at most `life` ago, and not far ahead. */
export function isCurrent(time: number, life: number, now: number): boolean {
  return time >= now - life && time <= now + REQUEST_LIFE;
}

/**
 * oldestId is SQL for a text that sorts before every ID from less than `age`
 * ago, by the database's clock. To store an ID and to delete old ones by one
 * clock is what makes a repeated write impossible, however long it waited.
 */
export function oldestId(age: number): string {
  return `printf('%013d', CAST(unixepoch('subsec') * 1000 AS INTEGER) - ${age})`;
}
