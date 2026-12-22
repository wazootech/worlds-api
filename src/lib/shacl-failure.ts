import { z } from "@hono/zod-openapi";
import type {
  InvalidShapesError,
  ShaclLimitError,
  ShaclViolationError,
} from "@wazootech/worlds-sdk/shacl";
import type { Context } from "hono";
import type { Env } from "@/env";
import { authorize, hasScope, SCOPE_DATA_READ } from "./auth";
import { respondError } from "./error-response";
import { ErrorRetryableSchema } from "./schemas";

/** How many violations or shape problems one response lists. */
export const MAX_LISTED = 20;

/** How much of one value or message a response repeats. Stored values can be huge. */
const MAX_TEXT = 500;

type ShaclError = ShaclViolationError | InvalidShapesError | ShaclLimitError;

const SHACL_ERROR_NAMES: ReadonlySet<string> = new Set<ShaclError["name"]>([
  "ShaclViolationError",
  "InvalidShapesError",
  "ShaclLimitError",
]);

/**
 * Whether a write was refused because of the world's shapes. Goes by name: the
 * error classes come with the validator, which only a world with shapes loads.
 */
export function isShaclError(error: unknown): error is ShaclError {
  return error instanceof Error && SHACL_ERROR_NAMES.has(error.name);
}

export const ShaclViolationSchema = z
  .object({
    focusNode: z.string().openapi({
      description: "The node that breaks the shape.",
    }),
    path: z.string().optional().openapi({
      description: "The property that was checked.",
    }),
    value: z.string().optional().openapi({
      description: "The value to blame, when there is one.",
    }),
    constraint: z.string().openapi({
      description: "The broken SHACL constraint, e.g. MinCount or Datatype.",
    }),
    shape: z.string().optional().openapi({
      description: "The broken shape. Omitted when the shape has no IRI.",
    }),
    message: z.string().openapi({
      description:
        "The shape's sh:message, or a description of the constraint.",
    }),
  })
  .openapi("ShaclViolation");

export const ShaclFailureResponseSchema = z
  .object({
    error: z.object({
      code: z
        .enum([
          "SHACL_VIOLATION",
          "INVALID_SHAPES",
          "SHACL_LIMIT_EXCEEDED",
          "INFERENCE_SIZE_GUARD",
        ])
        .openapi({
          description:
            "SHACL_VIOLATION: the write breaks the world's shapes. INVALID_SHAPES: the shapes themselves can't be used. SHACL_LIMIT_EXCEEDED: checking the write would read too many facts; split it into smaller writes. INFERENCE_SIZE_GUARD: the world has inference on, and reasoning over it with this write would need too much. Write less at once, or make the world smaller. A world over a limit refuses deletions too. To make a world smaller: set inference.enabled to false, delete what it doesn't need, set it to true again, and call POST /worlds/{worldId}/infer.",
        }),
      message: z.string(),
      retryable: ErrorRetryableSchema,
      violationCount: z.number().int().optional().openapi({
        description:
          "How many violations the write adds. Only with SHACL_VIOLATION, and only for a key with data:read.",
      }),
      violations: z
        .array(ShaclViolationSchema)
        .optional()
        .openapi({
          description: `The first ${MAX_LISTED} violations, long texts shortened. Only with SHACL_VIOLATION, and only for a key with data:read, because they can repeat stored facts.`,
        }),
    }),
  })
  .openapi("ShaclFailureResponse");

/** The 422 that write routes document, for the world's shapes and for inference. */
export const shaclFailureResponses = {
  422: {
    description:
      "The write was refused. Nothing was written, unless noted. Either because of the SHACL shapes in the world's graph https://wazoo.dev/ns/worlds#shapes: set shacl to false on the world to store writes unchecked. Or because the world has inference on and would be too large to reason over (INFERENCE_SIZE_GUARD). To make a world smaller: set inference.enabled to false, delete what it doesn't need, set it to true again, and call POST /worlds/{worldId}/infer. A 422 STORAGE_LIMIT_EXCEEDED means the write would pass a storage limit: delete data or ask for a higher limit. Of a large write, a part can be stored.",
    content: { "application/json": { schema: ShaclFailureResponseSchema } },
  },
};

/** Answers a write that the world's shapes refused. Nothing was written. */
export async function shaclFailureResponse(c: Context, error: ShaclError) {
  return respondError(c, await describe(c, error));
}

async function describe(
  c: Context,
  error: ShaclError,
): Promise<z.infer<typeof ShaclFailureResponseSchema>["error"]> {
  if (error.name === "ShaclLimitError") {
    return {
      code: "SHACL_LIMIT_EXCEEDED",
      message: `Checking this write against the world's shapes would read more than ${error.limit} facts. Split it into smaller writes.`,
    };
  }
  if (error.name === "InvalidShapesError") {
    const listed = error.problems.slice(0, MAX_LISTED).map(shorten);
    const more = error.problems.length - listed.length;
    return {
      code: "INVALID_SHAPES",
      message: `The world's shapes can't be used: ${listed.join(" ")}${more > 0 ? ` (and ${more} more)` : ""}`,
    };
  }
  // Anyone who can write can add a shape that makes violations quote stored
  // facts, so without data:read the details would be a way to read the world.
  const auth = await authorize(c.req.raw, c.env as Env);
  if (!hasScope(auth, SCOPE_DATA_READ)) {
    return {
      code: "SHACL_VIOLATION",
      message:
        "The write breaks the world's shapes. Details need a key with the data:read scope.",
    };
  }
  return {
    code: "SHACL_VIOLATION",
    message: shorten(error.message),
    violationCount: error.violations.length,
    violations: error.violations.slice(0, MAX_LISTED).map((violation) => ({
      ...violation,
      focusNode: shorten(violation.focusNode),
      message: shorten(violation.message),
      ...(violation.value !== undefined && { value: shorten(violation.value) }),
    })),
  };
}

/** shorten cuts a text a response repeats to at most MAX_TEXT characters. */
export function shorten(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
}
