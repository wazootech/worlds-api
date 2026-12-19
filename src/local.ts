import app from "./app";
import type { Env } from "./env";
import { localAccess, type AuthEnv } from "./lib/auth";

declare const LOCAL_ORIGIN: string;

// Only the local launcher binds this entry point, with a validated address.
// Check Host separately to reject DNS rebinding, and reject browser requests
// before routing. CORS alone does not prevent cross-origin writes.
function allowed(request: Request): boolean {
  const url = new URL(request.url);
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  return (
    (url.origin === LOCAL_ORIGIN ||
      (url.hostname === "localhost" &&
        url.origin.replace("localhost", "127.0.0.1") === LOCAL_ORIGIN)) &&
    (host === url.host || (!url.port && host === url.host + ":80")) &&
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
      typeof LOCAL_ORIGIN === "undefined" ||
      env.WAZOO_ENV ||
      !allowed(request)
    ) {
      return new Response("Local access denied", { status: 403 });
    }
    const bindings: AuthEnv = { ...env, [localAccess]: true };
    const response = await app.fetch(request, bindings, ctx);
    if (new URL(request.url).pathname === "/health") {
      response.headers.set("X-Worlds-Auth", "local");
    }
    return response;
  },
};
