const DAILY =
  "It starts again at 00:00 UTC. A paid Workers plan in that account has no daily limit.";
const FULL =
  "Delete worlds or facts that you don't need, or move that account to a paid Workers plan.";

/** LIMIT_MESSAGES are the limits of a user's Cloudflare account, for that user. */
export const LIMIT_MESSAGES = {
  DAILY_LIMIT: `The connected Cloudflare account used up its free requests of today. ${DAILY}`,
  ROWS_READ_LIMIT: `The connected Cloudflare account used up its free rows read of today. ${DAILY}`,
  ROWS_WRITTEN_LIMIT: `The connected Cloudflare account used up its free rows written of today. ${DAILY}`,
  DATABASE_FULL: `The database in the connected Cloudflare account has reached Cloudflare's size limit. ${FULL}`,
  STORAGE_FULL: `The databases in the connected Cloudflare account have reached Cloudflare's storage limit together. Delete databases that you don't need there, or move that account to a paid Workers plan.`,
} as const;

/** Limit is the code of a limit of the user's Cloudflare account. */
export type Limit = keyof typeof LIMIT_MESSAGES;

/** LIMITS are all codes of such limits. */
export const LIMITS = Object.keys(LIMIT_MESSAGES) as Limit[];

/** limitOf returns `code` if it is one of the limits. */
export const limitOf = (code: unknown): Limit | undefined =>
  LIMITS.find((limit) => limit === code);
