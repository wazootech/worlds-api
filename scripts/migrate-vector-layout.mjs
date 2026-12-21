#!/usr/bin/env node

/**
 * Moves every world's Vectorize vectors to the per-model layout
 * (worlds-sdk-ts#411), through the Cloudflare REST API, without embedding
 * anything again. See scripts/vector-layout.mjs for what each mode does.
 *
 * Usage:
 *   node scripts/migrate-vector-layout.mjs <count|copy|delete-old>
 *
 * Environment:
 *   CLOUDFLARE_API_TOKEN   token with D1 read and Vectorize edit
 *   CLOUDFLARE_ACCOUNT_ID  account of the worlds-api D1 and Vectorize index
 *   D1_DATABASE_ID         defaults to the production database in wrangler.toml
 *   VECTORIZE_INDEX        defaults to the production index in wrangler.toml
 *
 * Order for production: create the `model_key` metadata index, run `copy`,
 * deploy worlds-api, run `copy` again for writes made in between, check
 * search, then run `delete-old` (again later if it keeps some).
 *
 * It prints world ids and counts only, never vector metadata (customer text).
 */
import {
  listMigratableWorlds,
  migrateWorld,
} from "./vector-layout.mjs";

const mode = process.argv[2];
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const database =
  process.env.D1_DATABASE_ID ?? "2690b35a-e44c-4055-9585-badb2a021c3e";
const indexName = process.env.VECTORIZE_INDEX ?? "worlds-api-v1-metadata";
if (!["count", "copy", "delete-old"].includes(mode) || !token || !account) {
  console.error(
    "Usage: CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node scripts/migrate-vector-layout.mjs <count|copy|delete-old>",
  );
  process.exit(2);
}

const base = `https://api.cloudflare.com/client/v4/accounts/${account}`;

async function call(path, body, contentType = "application/json") {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": contentType },
    body,
  });
  const json = await response.json();
  if (!response.ok || !json.success) {
    const codes = (json.errors ?? []).map((error) => error.code).join(",");
    throw new Error(`${path}: HTTP ${response.status} (${codes})`);
  }
  return json.result;
}

const d1 = async (sql, params) =>
  (
    await call(
      `/d1/database/${database}/query`,
      JSON.stringify({ sql, params }),
    )
  )[0].results;

const vectors = `/vectorize/v2/indexes/${indexName}`;
const vectorize = {
  getByIds: async (ids) =>
    await call(`${vectors}/get_by_ids`, JSON.stringify({ ids })),
  upsert: async (entries) =>
    await call(
      `${vectors}/upsert`,
      entries.map((entry) => JSON.stringify(entry)).join("\n"),
      "application/x-ndjson",
    ),
  deleteByIds: async (ids) =>
    await call(`${vectors}/delete_by_ids`, JSON.stringify({ ids })),
};

const { worlds, skipped } = await listMigratableWorlds(d1);
console.log(
  `${worlds.length} worlds to ${mode}; ${skipped.length} skipped (model changed since their vectors were written; reindex moves them)`,
);
const total = { chunks: 0, found: 0, copied: 0, deleted: 0 };
for (const world of worlds) {
  const report = await migrateWorld({ d1, vectorize, ...world, mode });
  for (const key of Object.keys(total)) total[key] += report[key];
  console.log(JSON.stringify(report));
}
console.log(`total ${JSON.stringify(total)}`);
