import { it } from "vitest";
import { client } from "./client";
import { timeTravel } from "./time-travel";
import { trial } from "./trial";

const API = process.env.E2E_API_URL ?? "https://api.wazoo.dev";
const DATA = process.env.E2E_DATA_URL ?? "https://data.wazoo.dev";

/** A missing setting fails the run. Skipping would look like a pass. */
function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}. See real/README.md`);
  return value;
}

it("stores, searches and restores a World on a real Cloudflare account", async () => {
  const accountId = setting("TRIAL_CLOUDFLARE_ACCOUNT_ID");
  const token = setting("WAZOO_TRIAL_TOKEN");
  await trial({
    accountId,
    platform: client((path, init) => fetch(API + path, init), token),
    data: (key) => client((path, init) => fetch(DATA + path, init), key),
    rewind: timeTravel(accountId, setting("CLOUDFLARE_API_TOKEN")),
  });
});
