import { expect } from "vitest";
import type { Client } from "./client";
import { add, checkData, checkMeaning, countOf } from "./world-checks";

/** Names the Worlds this test makes, so it can tell them from any other. */
const NAME = "e2e-cloudflare";

type World = { id: string; displayName?: string; state?: string };

/** Trial is what one run needs. */
export type Trial = {
  /** The platform API, signed in as the trial account. */
  platform: Client;
  /** The data API, signed in with a World's key. */
  data: (key: string) => Client;
  /** Rewinds the database to before `change` ran. Left out without a token. */
  rewind?: (databaseId: string, change: () => Promise<void>) => Promise<void>;
};

/**
 * trial checks a connected Cloudflare account through a new World, then deletes
 * it. It refuses an account that holds any World it did not make, because
 * rewinding would undo that World's latest writes.
 */
export async function trial({ platform, data, rewind }: Trial) {
  const { connection } = await platform("GET", "/v1/users/me/cloudflare");
  expect(connection?.state, "the trial account must stay connected").toBe(
    "CONNECTED",
  );
  const { worlds = [] } = await platform<{ worlds?: World[] }>(
    "GET",
    "/v1/worlds",
  );
  const live = worlds.filter((world) => world.state !== "DELETED");
  if (live.some((world) => world.displayName !== NAME)) {
    throw new Error("Not a trial account: it holds other Worlds");
  }
  // Left behind by a run that was stopped.
  for (const { id } of live) await platform("DELETE", `/v1/worlds/${id}`);

  const { world } = await platform(
    "POST",
    "/v1/worlds",
    { displayName: NAME },
    201,
  );
  try {
    expect(world.storageLocation).toBe("CLOUDFLARE");
    const { token } = await platform(
      "POST",
      `/v1/worlds/${world.id}/auth/tokens`,
      { name: NAME, ttlSeconds: 3600 },
      201,
    );
    const own = data(token.token);
    await checkData(own, world.id);
    if (connection.searchByMeaning) await checkMeaning(own, world.id);
    if (rewind) {
      const before = await countOf(own, world.id);
      await rewind(connection.resources.databaseId, () =>
        add(own, world.id, ['<urn:e2e:later> <urn:e2e:is> "later" .']),
      );
      expect(await countOf(own, world.id)).toBe(before);
    }
  } finally {
    await platform("DELETE", `/v1/worlds/${world.id}`);
  }
}
