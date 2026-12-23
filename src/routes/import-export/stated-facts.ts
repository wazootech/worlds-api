/** Whether a read failed because the table is older than inference. */
export const lacksDerivedColumn = (error: unknown): boolean =>
  error instanceof Error && /no such column: derived/.test(error.message);

/** statedFactsUnknown is the body of an export that can't leave out inferred facts. */
export const statedFactsUnknown = {
  code: "INFERENCE_UNAVAILABLE",
  message:
    "This database can't tell stated facts from inferred ones, because its quads table has no 'derived' column. Export with includeInferred=true, or ask the operator to add the column.",
} as const;
