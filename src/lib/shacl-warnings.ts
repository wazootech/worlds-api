import { z } from "@hono/zod-openapi";
import type { CommitResult } from "@wazootech/worlds-sdk/quad-store";
import type { Context } from "hono";
import type { Env } from "../env";
import { authorize, hasScope, SCOPE_DATA_READ } from "./auth";
import { MAX_LISTED, ShaclViolationSchema, shorten } from "./shacl-failure";

export const ShaclWarningSchema = ShaclViolationSchema.extend({
  severity: z.enum(["Warning", "Info"]).openapi({
    description: "The shape's sh:severity. Neither blocks a write.",
  }),
}).openapi("ShaclWarning");

/** WarningFields are the parts of a write response that report SHACL warnings. */
export const WarningFieldsSchema = z.object({
  warningCount: z.number().int().optional().openapi({
    description:
      "How many new results at sh:Warning or sh:Info the write added. It was written anyway. Omitted when there are none.",
  }),
  warnings: z
    .array(ShaclWarningSchema)
    .optional()
    .openapi({
      description: `The first ${MAX_LISTED} of those results, long texts shortened. Only for a key with data:read, because they can repeat stored facts.`,
    }),
});

/**
 * SparqlUpdateResponseSchema is what a SPARQL update answers. The route's 200
 * stays untyped, since a query answers SPARQL JSON results; app.ts registers
 * this as its own component.
 */
export const SparqlUpdateResponseSchema = z
  .object({ ok: z.literal(true) })
  .extend(WarningFieldsSchema.shape)
  .passthrough()
  .openapi("SparqlUpdateResponse", {
    description:
      "What a SPARQL update answers. It can also carry vectorCleanup, when removing the vectors of deleted facts went wrong.",
  });

/** warningFields reports a write's SHACL warnings; nothing when there are none. */
export async function warningFields(
  c: Context,
  result: void | CommitResult,
): Promise<z.infer<typeof WarningFieldsSchema>> {
  const found = result?.warnings ?? [];
  if (found.length === 0) return {};
  // As with violations, the details could be a way to read the world.
  const auth = await authorize(c.req.raw, c.env as Env);
  if (!hasScope(auth, SCOPE_DATA_READ)) return { warningCount: found.length };
  return {
    warningCount: found.length,
    warnings: found.slice(0, MAX_LISTED).map((warning) => ({
      ...warning,
      severity: warning.severity ?? "Warning",
      focusNode: shorten(warning.focusNode),
      message: shorten(warning.message),
      ...(warning.path !== undefined && { path: shorten(warning.path) }),
      ...(warning.shape !== undefined && { shape: shorten(warning.shape) }),
      ...(warning.value !== undefined && { value: shorten(warning.value) }),
    })),
  };
}
