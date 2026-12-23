import { version } from "../package.json";
import { checkSignature, checkTime } from "./auth";
import { parseObject, readBody } from "./body";
import { databaseBytes, read, write } from "./database";
import type { Env } from "./env";
import { ConnectorError, errorResponse } from "./errors";
import { storePiece } from "./transfers";
import { runVectors, type VectorOperation } from "./vectors";

/** PROTOCOL is the version of docs/connector-protocol.md that this speaks. */
const PROTOCOL = 1;

const PIECE = /^\/v1\/transfers\/([^/]+)\/(\d{1,5})$/;
const VECTORS = /^\/v1\/vectors\/(query|get|upsert|delete)$/;

async function answer(request: Request, env: Env): Promise<Response> {
  const { id, checksum } = await checkSignature(request, env);
  const body = await readBody(request, checksum);
  // The body can arrive slowly, on purpose too.
  checkTime(id);
  const { method } = request;
  const { pathname } = new URL(request.url);

  const piece = method === "PUT" && PIECE.exec(pathname);
  if (piece) {
    return storePiece(env.DB, piece[1], Number(piece[2]), { checksum, body });
  }
  const vectors = method === "POST" && VECTORS.exec(pathname);
  if (vectors) {
    const operation = vectors[1] as VectorOperation;
    return runVectors(env.VECTORS, operation, parseObject(body));
  }
  switch (`${method} ${pathname}`) {
    case "GET /v1/status":
      return Response.json({
        protocol: PROTOCOL,
        version,
        vectors: env.VECTORS !== undefined,
        databaseBytes: await databaseBytes(env.DB),
      });
    case "POST /v1/read":
      return read(env.DB, parseObject(body));
    case "POST /v1/write":
      return write(env.DB, id, parseObject(body));
  }
  throw new ConnectorError("NOT_FOUND", "No such endpoint");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const response = await answer(request, env).catch(errorResponse);
    response.headers.set("X-Wazoo-Connector", version);
    response.headers.set("Cache-Control", "no-store");
    return response;
  },
};
