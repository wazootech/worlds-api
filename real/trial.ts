import { expect } from "vitest";
import type { Client } from "./client";
import {
  checkData,
  checkMeaning,
  checkRewind,
  type Rewind,
} from "./world-checks";

/** Names the Worlds this test makes, so it can tell them from any other. */
const NAME = "e2e-cloudflare";

type World = { id: string; displayName?: string; state?: string };

/** Trial is what one run needs. */
export type Trial = {
  /** The ID of the Cloudflare account that may be written to and rewound. */
  accountId: string;
  /** The platform API, signed in as the trial account. */
  platform: Client;
  /** The data API, signed in with a World's key. */
  data: (key: string) => Client;
  rewind: Rewind;
  /** How long a rewound database may take to show its earlier contents. */
  settleMs?: number;
};

/**
 * databaseOf returns the ID of the database to test on. It refuses a login
 * that is not set up for this, or that is connected to another account. The
 * errors name no account, because the logs are public.
 */
async function databaseOf(platform: Client, accountId: string) {
  const { connection } = await platform("GET", "/v1/users/me/cloudflare");
  expect(connection?.state, "the trial account must stay connected").toBe(
    "CONNECTED",
  );
  if (connection?.accountId !== accountId) {
    throw new Error("Not the trial account: another one is connected");
  }
  expect(connection.searchByMeaning, "a search index is connected").toBe(true);
  const databaseId = connection.resources?.databaseId;
  if (!databaseId) throw new Error("The connection names no database");
  return databaseId;
}

/** Deletes Worlds left by a stopped run, and refuses a login with others. */
async function removeLeftovers(platform: Client) {
  const { worlds } = await platform<{ worlds: World[] }>("GET", "/v1/worlds");
  const live = worlds.filter((world) => world.state !== "DELETED");
  if (live.some((world) => world.displayName !== NAME)) {
    throw new Error("Not a trial account: it holds other Worlds");
  }
  for (const { id } of live) await platform("DELETE", `/v1/worlds/${id}`);
}

/**
 * trial checks a connected Cloudflare account through a new World, then deletes
 * it. It refuses an account that holds any World it did not make, because
 * rewinding would undo that World's latest writes.
 */
export async function trial(options: Trial) {
  const { accountId, platform, data, rewind, settleMs = 60_000 } = options;
  const databaseId = await databaseOf(platform, accountId);
  await removeLeftovers(platform);

  const { world } = await platform(
    "POST",
    "/v1/worlds",
    { displayName: NAME },
    201,
  );
  const remove = () => platform("DELETE", `/v1/worlds/${world.id}`);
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
    await checkMeaning(own, world.id);
    await checkRewind(own, world.id, databaseId, rewind, settleMs);
  } catch (error) {
    // The first error says what is wrong. The next run deletes what is left.
    await remove().catch(() => {});
    throw error;
  }
  await remove();
}
