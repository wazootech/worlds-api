import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import app from "@/app";
import local from "@/local";
import {
  addApiKey,
  executionCtx,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
} from "./helpers/byok-cleanup-harness";

useCleanupHarness();
beforeEach(() => {
  vi.stubGlobal("LOCAL_ORIGIN", "http://127.0.0.1:8787");
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function request(
  path = "/worlds",
  headers: Record<string, string> = {},
  body?: string,
) {
  return new Request("http://127.0.0.1:8787" + path, {
    headers: {
      host: "127.0.0.1:8787",
      "content-type": "application/json",
      ...headers,
    },
    method: body ? "POST" : "GET",
    body,
  });
}

it("enables local world creation only on the dedicated entry point", async () => {
  const env = makeEnv();
  expect((await app.fetch(request(), env, executionCtx)).status).toBe(401);
  const call = (req: Request) => local.fetch(req, env, executionCtx);
  expect((await call(request("/health"))).headers.get("X-Worlds-Auth")).toBe(
    "local",
  );
  const created = await call(
    request("/worlds", {}, '{"displayName":"Example"}'),
  );
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  expect((await call(request("/worlds/" + id))).status).toBe(200);
  expect(
    (await call(request("/namespaces/local/embedding-providers"))).status,
  ).toBe(403);
  expect((await call(request("/api-keys"))).ok).toBe(false);
});

it("preserves credentials and refuses invalid ones without falling back", async () => {
  const env = makeEnv();
  await addApiKey("reader", "ns-1", ["data:read"]);
  const path = "/worlds/" + WORLD_A;
  const reader = { authorization: "Bearer reader" };
  const call = (req: Request) => local.fetch(req, env, executionCtx);
  expect((await call(request(path))).ok).toBe(false);
  expect((await call(request(path, reader))).status).toBe(200);
  expect((await call(request("/worlds", reader, "{}"))).status).toBe(403);
  for (const authorization of ["Bearer invalid", "Basic invalid", ""]) {
    expect((await call(request("/worlds", { authorization }))).status).toBe(
      401,
    );
  }
});

it("fails closed outside the launcher and in deployed environments", async () => {
  for (const WAZOO_ENV of ["prod", "preview", "qa"]) {
    expect(
      (await local.fetch(request(), makeEnv({ WAZOO_ENV }), executionCtx))
        .status,
    ).toBe(403);
  }
  vi.unstubAllGlobals();
  expect((await local.fetch(request(), makeEnv(), executionCtx)).status).toBe(
    403,
  );
});

it("rejects foreign hosts and browser origins before writes", async () => {
  for (const [name, value] of [
    ["host", "example.org"],
    ["origin", "null"],
    ["origin", "https://console.wazoo.dev"],
    ["sec-fetch-site", "cross-site"],
  ]) {
    const req = request("/worlds", { [name]: value }, "{}");
    expect((await local.fetch(req, makeEnv(), executionCtx)).status).toBe(403);
  }
});

it.each(["127.0.0.1:9000", "127.0.0.2:9154", "[::1]:9000", "127.0.0.1:80"])(
  "accepts only the configured endpoint %s",
  async (host) => {
    const url = new URL("http://" + host);
    vi.stubGlobal("LOCAL_ORIGIN", url.origin);
    const req = new Request(url.origin + "/worlds", { headers: { host } });
    expect((await local.fetch(req, makeEnv(), executionCtx)).status).toBe(200);
    expect((await local.fetch(request(), makeEnv(), executionCtx)).status).toBe(
      403,
    );
  },
);

it("refuses non-loopback addresses, invalid ports and unsafe overrides", () => {
  for (const option of [
    "--ip=0.0.0.0",
    "--ip=::",
    "--ip=192.168.1.1",
    "--ip=example.org",
    "--port=65536",
    "--port=0",
    "--remote",
    "--tunnel",
  ]) {
    const result = spawnSync(
      process.execPath,
      ["scripts/dev.mjs", "--local", option],
      { encoding: "utf8", timeout: 3000 },
    );
    expect(result.status).toBe(1);
  }
});
