import { createRoute, type z } from "@hono/zod-openapi";
import {
  forbiddenResponse,
  namespaceParam,
} from "@/routes/namespace-budget/shared";
import {
  ActivateSchema,
  ConnectionErrorSchema,
  ConnectionListSchema,
  connectionParams,
  ConnectionResponseSchema,
  ConnectorErrorSchema,
  PreparedSchema,
  PrepareSchema,
  StartedEmptySchema,
  StartEmptySchema,
} from "./schemas";

const path = "/admin/namespaces/{namespace}/connections";
const one = `${path}/{connection}`;

const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});
const body = <T extends z.ZodType>(schema: T) => ({
  required: true,
  content: { "application/json": { schema } },
});
const error = (description: string) => json(description, ConnectionErrorSchema);
/** Only here can the connector report a limit of the user's account. */
const connectorError = (description: string) =>
  json(description, ConnectorErrorSchema);
const shared = {
  tags: ["Admin"],
  security: [{ bearerWorldsToken: [] }],
};
const missing = { 404: error("The namespace has no such connection.") };
const deleted = { 410: error("The namespace was deleted.") };
const invalid = { 400: error("The request or the address is not valid.") };
const unusable = {
  502: connectorError(
    "The connector did not answer, refused, or is over a limit.",
  ),
  503: error("No secret is configured to protect connection keys."),
};

export const prepareRoute = createRoute({
  ...shared,
  method: "post",
  path,
  operationId: "prepareConnection",
  summary: "Prepare a connection",
  description:
    "Admin-only. Returns the names, public keys and file for the connector in a user's Cloudflare account. Asking again returns the same names and keys.",
  request: { params: namespaceParam, body: body(PrepareSchema) },
  responses: {
    200: json("What to upload", PreparedSchema),
    ...invalid,
    403: forbiddenResponse,
    409: error("Another Cloudflare account is connected, or holds worlds."),
    ...deleted,
    503: unusable[503],
  },
});

export const listRoute = createRoute({
  ...shared,
  method: "get",
  path,
  operationId: "listConnections",
  summary: "List connections",
  description:
    "Admin-only. Lists the Cloudflare accounts of a namespace, disconnected ones included, without contacting them.",
  request: { params: namespaceParam },
  responses: {
    200: json("The connections", ConnectionListSchema),
    403: forbiddenResponse,
  },
});

export const getRoute = createRoute({
  ...shared,
  method: "get",
  path: one,
  operationId: "getConnection",
  summary: "Check a connection",
  description: "Admin-only. Returns one connection after asking its connector.",
  request: { params: connectionParams },
  responses: {
    200: json("The connection", ConnectionResponseSchema),
    403: forbiddenResponse,
    ...missing,
  },
});

export const removeRoute = createRoute({
  ...shared,
  method: "delete",
  path: one,
  operationId: "removeConnection",
  summary: "Disconnect an account",
  description:
    "Admin-only. Erases the keys and stops using the connection. Changes nothing in the user's Cloudflare account.",
  request: { params: connectionParams },
  responses: getRoute.responses,
});

export const activateRoute = createRoute({
  ...shared,
  method: "post",
  path: `${one}/activate`,
  operationId: "activateConnection",
  summary: "Activate a connection",
  description:
    "Admin-only. Checks the uploaded connector and its database, and starts using it.",
  request: { params: connectionParams, body: body(ActivateSchema) },
  responses: {
    200: json("The connection", ConnectionResponseSchema),
    ...invalid,
    403: forbiddenResponse,
    ...missing,
    409: error("The database is lost, or belongs to another connection."),
    ...deleted,
    ...unusable,
  },
});

export const startEmptyRoute = createRoute({
  ...shared,
  method: "post",
  path: `${one}/start-empty`,
  operationId: "startEmptyConnection",
  summary: "Give up the worlds of a lost database",
  description:
    "Admin-only. Removes the records of a lost database's worlds, and uses a new database.",
  request: { params: connectionParams, body: body(StartEmptySchema) },
  responses: {
    ...activateRoute.responses,
    200: json("The connection and the removed worlds", StartedEmptySchema),
    409: error("The database isn't lost, or the number of worlds changed."),
  },
});
