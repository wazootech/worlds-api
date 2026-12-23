import { z } from "@hono/zod-openapi";
import { CONNECTION_ERRORS } from "@/lib/connections/error-list";
import { namespaceParam } from "@/routes/namespace-budget/shared";

type Code = (typeof CONNECTION_ERRORS)[number]["code"];
/** What only a connector says, when its account has reached a limit of D1. */
const ACCOUNT_LIMITS = [
  "ROWS_READ_LIMIT",
  "ROWS_WRITTEN_LIMIT",
  "DATABASE_FULL",
  "STORAGE_FULL",
] as const satisfies readonly Code[];
type AccountLimit = (typeof ACCOUNT_LIMITS)[number];

const CODES = CONNECTION_ERRORS.map(({ code }) => code).filter(
  (code): code is Exclude<Code, AccountLimit> =>
    !ACCOUNT_LIMITS.some((limit) => limit === code),
);

const errorWith = <T extends string>(codes: readonly T[]) =>
  z.object({
    error: z.object({
      code: z.enum(["INVALID_ARGUMENT", "SERVICE_UNAVAILABLE", ...codes]),
      message: z.string(),
      retryable: z.boolean(),
    }),
  });

/** ConnectionErrorSchema is an error of the setup, or one that any request can have. */
export const ConnectionErrorSchema = errorWith(CODES).openapi(
  "ConnectionErrorResponse",
);

/** ConnectorErrorSchema is the same after a connector was asked. */
export const ConnectorErrorSchema = errorWith([
  ...CODES,
  ...ACCOUNT_LIMITS,
]).openapi("ConnectorErrorResponse");

const CheckSchema = z
  .object({
    ok: z.boolean(),
    databaseBytes: z.number().int().optional(),
    code: z.string().optional().openapi({
      description:
        "Why the connector can't be used: a code that starts with DATABASE_, CONNECTOR_ or DAILY_.",
    }),
    objects: z.array(z.string()).optional().openapi({
      description:
        "With DATABASE_CHANGED: what is in the database but not ours.",
    }),
  })
  .openapi("ConnectionCheck");

export const ConnectionSchema = z
  .object({
    id: z.string(),
    state: z.enum(["prepared", "active", "blocked", "disconnected"]),
    cloudflareAccountId: z.string(),
    address: z.string().optional(),
    version: z.string().optional(),
    latestVersion: z.string(),
    vectors: z.boolean().optional().openapi({
      description: "Whether a vector index is connected.",
    }),
    worlds: z.number().int().openapi({
      description:
        "Worlds that belong to it and are not deleted. The number for lostWorlds.",
    }),
    storageId: z.string().optional().openapi({
      description:
        "Names the storage that new worlds are created in, once it was activated. It changes only when the worlds in it are given up.",
    }),
    deletedWorlds: z.number().int().openapi({
      description: "Deleted worlds that belong to it, until they are purged.",
    }),
    removedWorldIds: z.array(z.string()).openapi({
      description:
        "Worlds that were given up, until an activation confirms that their records are removed.",
    }),
    oldWorkers: z.array(z.string()).openapi({
      description:
        "Workers of earlier keys whose deletion was not confirmed. Each may still accept its key.",
    }),
    createTime: z.string(),
    activateTime: z.string().optional(),
    check: CheckSchema.optional(),
  })
  .openapi("Connection");

export const ConnectionResponseSchema = z
  .object({ connection: ConnectionSchema })
  .openapi("ConnectionResponse");

export const ConnectionListSchema = z
  .object({ connections: z.array(ConnectionSchema) })
  .openapi("ConnectionList");

export const PrepareSchema = z
  .object({
    cloudflareAccountId: z.string().regex(/^[0-9a-f]{32}$/),
    replaceKey: z.boolean().default(false),
  })
  .openapi("PrepareConnectionRequest");

export const PreparedSchema = z
  .object({
    connection: ConnectionSchema,
    name: z.string(),
    workerName: z.string(),
    keys: z.string().openapi({
      description: "The value of the Worker's variable KEYS.",
    }),
    worker: z.object({
      file: z.string(),
      content: z.string(),
      sha256: z.string(),
      version: z.string(),
      compatibilityDate: z.string(),
    }),
  })
  .openapi("PreparedConnection");

const address = z.string().max(200).openapi({
  example: "https://wazoo-e05b1c2d3e4f5a6b.example.workers.dev",
});

export const ActivateSchema = z
  .object({
    address,
    deletedWorkers: z.array(z.string().max(64)).max(100).default([]).openapi({
      description:
        "Names from oldWorkers that Cloudflare confirmed as deleted, or answered 404 for.",
    }),
    removedWorldIds: z
      .array(z.string().max(200))
      .max(10_000)
      .default([])
      .openapi({
        description: "IDs from removedWorldIds whose records you removed.",
      }),
  })
  .openapi("ActivateConnectionRequest");

export const StartEmptySchema = z
  .object({ address, lostWorlds: z.number().int().nonnegative() })
  .openapi("StartEmptyRequest");

export const StartedEmptySchema = z
  .object({
    connection: ConnectionSchema,
    removedWorldIds: z.array(z.string()),
  })
  .openapi("StartedEmpty");

export const connectionParams = namespaceParam.extend({
  connection: z
    .string()
    .min(1)
    .max(64)
    .openapi({ param: { name: "connection", in: "path", required: true } }),
});
