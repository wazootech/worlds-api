import { z } from "@hono/zod-openapi";
import { ErrorResponseSchema } from "@/lib/schemas";

/**
 * vectorsUnusable is the body of a refused export or import of vectors. The code
 * is one that published clients know: a new one would break those that list them
 * all. The reason tells it apart.
 */
export const vectorsUnusable = (message: string) =>
  ({ code: "INVALID_ARGUMENT", reason: "VECTORS_UNUSABLE", message }) as const;

/** The 400 of the routes that can take or give vectors. */
export const vectorsBadRequest = {
  400: {
    description:
      "Bad request. With the reason VECTORS_UNUSABLE, only the vectors are the problem: move the facts without them.",
    content: {
      "application/json": {
        schema: ErrorResponseSchema.extend({
          error: ErrorResponseSchema.shape.error.extend({
            reason: z.enum(["VECTORS_UNUSABLE"]).optional().openapi({
              description:
                "Set when the vectors can't be used: the world to export has none that are complete and current, or those to import are damaged, missing, or from another model than the world's.",
            }),
          }),
        }).openapi("VectorsErrorResponse"),
      },
    },
  },
};
