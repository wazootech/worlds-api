/**
 * isDatabaseError is true for an error that D1 raised, also when the engine
 * wrapped it. Its text names tables and SQL, so it is for the log only.
 */
export function isDatabaseError(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (/^D1_[A-Z_]*ERROR/.test(cause.message)) return true;
  }
  return false;
}
