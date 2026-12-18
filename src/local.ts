import app from "./app";
import type { Env } from "./env";
import { localAccess } from "./lib/auth";

declare const LOCAL_LAUNCH: boolean;

// Only the local launcher binds this entry point, on a fixed loopback port.
// Check Host separately to reject DNS rebinding, and reject browser requests
// before routing. CORS alone does not prevent cross-origin writes.
function allowed(request: Request): boolean {
  const url = new URL(request.url);
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  return (
    url.protocol === "http:" &&
    (url.host === "127.0.0.1:8787" || url.host === "localhost:8787") &&
    host === url.host &&
    (origin === null || origin === url.origin) &&
    (site === null || site === "same-origin" || site === "none")
  );
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: Parameters<typeof app.fetch>[2],
  ) {
    if (
      typeof LOCAL_LAUNCH === "undefined" ||
      !LOCAL_LAUNCH ||
      env.WAZOO_ENV ||
      !allowed(request)
    ) {
      return new Response("Local access denied", { status: 403 });
    }
    const bindings = { ...env, [localAccess]: true };
    const response = await app.fetch(request, bindings, ctx);
    if (new URL(request.url).pathname === "/health") {
      response.headers.set("X-Worlds-Auth", "local");
    }
    return response;
  },
};
