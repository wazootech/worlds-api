import { describe, it } from "vitest";
import { client } from "./client";
import { timeTravel } from "./time-travel";
import { trial } from "./trial";

const API = process.env.E2E_API_URL ?? "https://api.wazoo.dev";
const DATA = process.env.E2E_DATA_URL ?? "https://data.wazoo.dev";
const {
  WAZOO_TRIAL_TOKEN: token,
  TRIAL_CLOUDFLARE_ACCOUNT_ID: account,
  CLOUDFLARE_API_TOKEN: cloudflareToken,
} = process.env;

describe.skipIf(!token)("a real connected Cloudflare account", () => {
  it("stores, searches and restores a World", async () => {
    await trial({
      platform: client((path, init) => fetch(API + path, init), token!),
      data: (key) => client((path, init) => fetch(DATA + path, init), key),
      ...(account &&
        cloudflareToken && {
          rewind: timeTravel(account, cloudflareToken),
        }),
    });
  });
});
