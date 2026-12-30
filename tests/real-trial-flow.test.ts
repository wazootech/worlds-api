import { expect, it, vi } from "vitest";
import app from "@/app";
import { client, type Send } from "../real/client";
import { trial } from "../real/trial";
import { useCloudflareAccount } from "./helpers/cloudflare-account";

// The real-provider checks, run against the real connector on a local D1. The
// platform API is stood in for: it lives in wazoo-api.
vi.setConfig({ testTimeout: 120_000 });
const cloud = useCloudflareAccount();

const send: Send = async (path, init) =>
  app.request(
    path,
    init,
    cloud.env as never,
    {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as never,
  );

/** The platform routes the trial calls, answered by the Worlds API. */
function platform(others: string[] = []): Send {
  const worlds = new Set<string>();
  return async (path, { method, body }) => {
    if (path === "/v1/users/me/cloudflare") {
      return Response.json({ connection: { state: "CONNECTED" } });
    }
    if (path.endsWith("/auth/tokens")) {
      return Response.json({ token: { token: "w-token" } }, { status: 201 });
    }
    if (method === "GET") {
      const listed = others.map((displayName) => ({ id: "x", displayName }));
      return Response.json({ worlds: listed });
    }
    if (method === "DELETE") {
      const id = path.split("/").pop()!;
      expect((await cloud.user("DELETE", `/worlds/${id}`)).status).toBeLessThan(
        300,
      );
      worlds.delete(id);
      return Response.json({});
    }
    const made = await cloud.user(
      "POST",
      "/worlds",
      JSON.parse(body as string),
    );
    const id = made.body.worldId ?? made.body.uid ?? made.body.id;
    worlds.add(id);
    return Response.json(
      { world: { id, storageLocation: "CLOUDFLARE" } },
      { status: 201 },
    );
  };
}

it("passes against a connected account", async () => {
  await cloud.connect();
  await trial({
    platform: client(platform(), "platform-token"),
    data: (key) => client(send, key),
  });
});

it("refuses an account that holds other Worlds", async () => {
  await expect(
    trial({
      platform: client(platform(["My notes"]), "platform-token"),
      data: (key) => client(send, key),
    }),
  ).rejects.toThrow("Not a trial account");
});
