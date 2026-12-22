import type { Context } from "hono";
import { respondError } from "@/lib/error-response";

/** StorageLimitError stops a write that would pass a storage limit. */
export class StorageLimitError extends Error {
  constructor() {
    super("The write would pass a storage limit.");
    this.name = "StorageLimitError";
  }
}

/** Whether a write failed at a storage limit. The engine may wrap the error. */
export function isStorageLimitError(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause.name === "StorageLimitError") return true;
  }
  return false;
}

/** The body of a refused write. */
export const storageLimitError = {
  code: "STORAGE_LIMIT_EXCEEDED",
  message:
    "This write would pass the storage limit of the world, or of all worlds of the account together, where deleted worlds count until they are purged. Delete data or ask for a higher limit. Reads, exports and deletes still work. A large write can be stored in part.",
} as const;

/** Answers a write that a storage limit stopped. */
export function storageLimitResponse(c: Context) {
  return respondError(c, storageLimitError);
}
