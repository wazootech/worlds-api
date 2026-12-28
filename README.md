# Worlds API

Data-plane API for Wazoo worlds. This repo owns the `data.wazoo.dev`
Cloudflare Worker.

## Try Worlds locally without keys

On a trusted single-user machine, run `pnpm install`, then `pnpm dev --local`.
No Cloudflare account, admin key or environment file is required. In another
terminal, create a world and list it:

```sh
curl -i http://127.0.0.1:8787/health
curl http://127.0.0.1:8787/worlds -H 'Content-Type: application/json' -d '{"displayName":"My world"}'
curl http://127.0.0.1:8787/worlds
```

Look for `X-Worlds-Auth: local` on the health response. Anyone who can reach
this port can read and modify the `local` namespace. Never forward or proxy
the port. Stop the server with Ctrl+C. The separate local D1 database persists
across restarts. Search uses keywords without a remote Vectorize binding.

The default is `127.0.0.1:8787`. To change it, run
`pnpm dev --local --ip 127.0.0.1 --port 9000` and adjust the URLs above.
Only loopback addresses (`127.x.x.x`, `localhost`, or `::1`) and ports
1–65535 are accepted. Leave
`WAZOO_ENV` unset. Cross-origin browser requests are rejected. Without an
Authorization header, requests get only `data:read` and `data:write`.
Keys in this database retain their own permissions. Invalid credentials
are rejected. Run `pnpm dev` for normal authenticated development.

## Responsibility

- World data metadata inside the data plane.
- Quad/chunk storage backed by Cloudflare D1.
- Search, import, and export endpoints.
- World-scoped API keys with the `wzw_` prefix.
- Deployment config for this one service: `wrangler.toml` and CI.

This service treats `namespace` as an opaque grouping string. In Wazoo private
beta, `wazoo-api` passes `namespace = user.uid`.

## Architecture and boundaries

The Wazoo Worlds surface is split into two planes, each with its own auth
surface and its own client package:

| Plane                 | Service                         | Auth                     | Owns                                                                                                                           | Client                                                                                                     |
| --------------------- | ------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Platform (management) | `wazoo-api` (`api.wazoo.dev`)   | platform tokens (`wzp_`) | accounts, platform tokens, usage/limits/billing, and the _policy facade_ over worlds                                           | `@wazootech/client` (generated from the platform OpenAPI)                                                  |
| Data plane            | `worlds-api` (`data.wazoo.dev`) | world keys (`wzw_`)      | world data in shared Cloudflare D1, metadata, keys, quad/chunk storage, search/SPARQL/import/export/reindex, lifecycle + purge | the generated `@wazootech/worlds-client` data-plane HTTP client and the embeddable `@wazootech/worlds-sdk` |

### The cut (intentional)

- **The data plane is the single writer of world lifecycle and world keys.**
  `POST /worlds` inserts world metadata into the shared D1 `worlds` table;
  `/api-keys` mints data-plane keys. A self-hosted
  `worlds-api` is therefore fully functional standalone — worlds, keys, and data
  operations — with zero management-plane dependency. That is the original
  design goal: people can self-host the data plane without running the platform.
- **The platform plane is a policy facade over the data plane.** `wazoo-api`
  `/v1/worlds` CRUD and world-token endpoints call `worlds-api` admin endpoints
  (`/api-keys`, world lifecycle) with `WORLDS_API_ADMIN_KEY`, then layer
  platform policy on top: quotas, usage/limits, billing gates, and
  `MAX_WORLDS_EXCEEDED`. The two `/worlds` surfaces are not peers — one is
  storage ownership, the other is policy.
- `namespace` is the tenancy boundary between the planes: an opaque grouping
  string (in the hosted beta, `wazoo-api` passes `namespace = user.uid`).
  Data-plane keys resolve namespace from the key; admin calls pass it
  explicitly.

### Where cuts are supposed to go (decision record)

The historical confusion about "where do cuts go" comes from three overlaps that
were never explicitly resolved. This section resolves them:

1. **World CRUD appears twice.** `/worlds` (data plane) and `/v1/worlds`
   (platform) look duplicated. Decision: keep the data plane as the sole writer
   of world lifecycle and metadata; the platform facade must not persist its own
   world state. Platform-side world policy (quotas, billing, usage) is derived
   state, not a second world record.
2. **World keys are minted in two places.** `worlds-api /api-keys` is the
   minting authority; `wazoo-api /v1/worlds/{worldId}/auth/tokens` is a scoped
   facade that already mints through the data-plane admin surface. Keep one mint
   (the data plane); the platform endpoint stays a thin alias and must not mint
   independently.
3. **The hosted beta is a proxy, not the model.** In the hosted beta,
   `wazoo-api` provisions everything through `WORLDS_API_ADMIN_KEY`. That admin
   surface is an implementation detail of the platform facade, not a second
   public API; self-hosted deployments use the same endpoints with their own
   admin key.

### Consequences for client packages

- `@wazootech/client` covers the platform plane only (management-plane operations).
- The data plane has its own typed HTTP client, `@wazootech/worlds-client`,
  generated from this repo's OpenAPI document and kept in
  [`clients/typescript`](clients/typescript), so a contract change and the
  client move in one pull request.
- `@wazootech/worlds-sdk` is the embeddable SDK (in-process graph operations over any
  backend). Its `import`/`export`/`search`/`sparql`/`reindex` methods must stay
  shape-identical with the data-plane HTTP endpoints so the SDK and the HTTP
  client expose one contract.

## Routes

- Worlds: `/worlds`, `/worlds/:worldId`
- Search: `/worlds/:worldId/search`
- Provenance (per-world, on for new worlds): `/worlds/:worldId/provenance`.
  Worlds created before this default keep it off until it is turned on. An
  import with a `source` into a world that keeps none answers `sourceIgnored`
- SHACL shapes (per-world, on by default): put them in the graph
  `https://schema.wazoo.dev/ShapesGraph`, and a write that breaks them gets a 422.
  Shapes at its older address, `https://wazoo.dev/ns/worlds#shapes`, count too
- Import: `/worlds/:worldId/import`
- Export: `/worlds/:worldId/export`
- Usage per UTC day, kept for 400 days: `/worlds/:worldId/usage`, and
  `/admin/namespaces/:namespace/usage` for the admin key
- API keys: `/api-keys`
- Liveness: `/health`
- Readiness: `/ready`

For error codes and retry guidance, see the [error reference](docs/errors.md).

### API key lifetime

`POST /api-keys` requires `WORLDS_API_ADMIN_KEY`. Pass `scopes` to grant
`data:read`, `data:write`, or `embeddings:admin`. Omission grants
`data:read` and `data:write`. Pass an integer `ttlSeconds` from 1 to
2,592,000. Omission sets a 30-day lifetime.

Create responses include the UTC `expiresAt` timestamp. Authentication allows
five seconds for clock skew. Expired keys remain listed until revoked. The
Worker admin key rotates separately through Infisical.

At cutover, control-plane initialization revokes existing unbounded World
keys. Operators must issue replacements and update the apps that use them.
Rolling back the Worker does not restore revoked keys.

## World identity

Worlds API mints `w_<ULID>` IDs; clients provide display name and optional configuration, not a slug or ID. World responses expose the value as `id`, storage uses `world_id`, and every world-scoped route uses the same value as its `worldId` path parameter. There is no slug or legacy-identity fallback.

Normal data-plane keys resolve namespace from the key. Admin calls pass
`namespace` in the request body or query string.

The `/admin/namespaces/{namespace}/delete` and `/admin/purge` endpoints are
admin-only and exist for the platform facade and account-deletion flows.

## Usage counters

The API counts each world's requests, SPARQL runs, imported and exported
statements in the `world_usage` table, one row per world and UTC day. It calls
nobody: whoever needs the numbers reads them.

An isolate or process collects the counts and stores them 10 seconds later, off
the response path. Counts not yet stored are lost when it stops, so a number can
be slightly too low. Don't bill from it.

## World lifecycle

![A world's lifecycle. The owner asks to create a world; wazoo-api checks quota and either refuses with MAX_WORLDS_EXCEEDED or calls worlds-api with the admin key, which creates the world and mints a world key shown once. While in use the owner can suspend and resume it. Deleting soft-deletes the world; for 30 days the owner can undelete it, after which a daily sweep purges its vectors and quads permanently.](docs/diagrams/world-lifecycle.svg)

Time runs left to right; the stroke shows who is acting and the red diamonds are
the steps that cannot be undone. Deleting a world is a soft delete: the world
enters a 30-day grace period during which its owner can restore it with the
Platform API, `POST /v1/worlds/{worldId}/undelete`. Suspending and resuming go
through the Platform API too. The calls here with the same names take the admin
key. After the grace period, the daily purge sweep (the `0 0 * * *` cron, or
`/admin/purge` to force it) deletes the world's vectors, then its quads, and
marks it purged. Purged worlds cannot be restored. The world's row stays without
its name. When an account is deleted, the names of its worlds and keys go at
once, and its worlds cannot be restored.

A world's own key can delete it here without the platform. So `wazoo-api` asks
`GET /admin/namespaces/{namespace}/deleted-worlds` which worlds are deleted, and
until when they can be restored.

The diagram is generated from
[`docs/diagrams/world-lifecycle.feynman.json`](docs/diagrams/world-lifecycle.feynman.json)
with the [`feynman-diagram`](https://github.com/EthanThatOneKid/feynman-diagram)
skill.

## Configuration

- `WORLDS_API_ADMIN_KEY`: admin key used by `wazoo-api` for provisioning and API-key
  management. This is the only secret worlds-api reads.
- `SPARQL_MAX_RESULTS` (default `1000`): most results a SPARQL `SELECT` returns.
  When there are more, the answer has the header `X-Results-Truncated: true`.
  Invalid values keep the default.
- `SPARQL_MAX_ROWS` (default `100000`): most rows one SPARQL query or update may
  build while it runs. Long text, or much more work than usual for each row,
  reaches the limit with fewer rows. Past it, the request gets a 400
  `QUERY_TOO_LARGE` and an update writes nothing. Zero, a negative number or text keeps the default.
- `SPARQL_MAX_RESPONSE_BYTES` (default `5242880`, 5 MiB): largest body a SPARQL
  `SELECT` may return. A larger result gets a 400 `QUERY_TOO_LARGE` and is never
  shortened to fit. Invalid values keep the default, as above.
- `SPARQL_MAX_CONCURRENT` (default `1`): most SPARQL requests one Worker isolate
  runs at once on worlds in our own database. One more gets a 503 `SERVER_BUSY` with `Retry-After: 1` right
  away and is not queued. Raise it only when one request's worst case (about
  65 MB with the row limit above) times the value fits in the 128 MB an isolate
  has. Invalid values keep the default, as above.
- SPARQL requests on worlds in connected Cloudflare accounts have slots of their
  own, so a slow account doesn't delay others. An isolate runs two at once, and one
  for each connection. Each may build 30,000 rows, or `SPARQL_MAX_ROWS` if that is
  less. Their memory (about 20 MB each) is part of the 64 MB that all answers of
  connected accounts share. Without room, the answer is the same 503.

Deployed secrets live in Infisical (`prod`, and `preview` for PR previews) and
reach the prod and preview Workers through the Cloudflare Workers Secret Sync;
see [PR previews](#pr-previews). Local development brings its own
resources and uses your own `.dev.vars`; it needs no org credentials. See
[CONTRIBUTING.md](CONTRIBUTING.md) for local setup and
[secret-registry.md](secret-registry.md) for how the Workers Secret Sync and CI
each receive the deployed values.

Worlds API's control-plane DDL is defined in `src/lib/d1-schema.ts`. The
`@wazootech/worlds-cloudflare` owns the data-plane tables, indexes, and schema
compatibility checks. Database resets are separate rollout actions.

## Health checks

- Local: `pnpm run health:local`
- The preview: `pnpm run health:local https://preview.data.wazoo.dev`
- A PR preview: `pnpm run health:local https://<alias>.preview.data.wazoo.dev`

`/health` checks liveness and database connectivity. `/ready` checks that the
control-plane schema matches this service. The health script probes both and
requires `WORLDS_API_ADMIN_KEY` for its authenticated checks. Export your local
key for a local run:

```sh
WORLDS_API_ADMIN_KEY=<your local key> pnpm run health:local
```

## Development

```sh
pnpm install
cp .dev.vars.example .dev.vars   # then set your own WORLDS_API_ADMIN_KEY
pnpm run dev
pnpm run typecheck
pnpm run build
```

The `*.spec.md` files state the API's security invariants (keys stay in their
namespace, SPARQL updates need write scope, provenance writers come from the
key, and the world SDK opens only through `getWorldSdk`). Each invariant names
a test, which runs with the rest of `pnpm test`. To check that the specs and
their tests still agree, run
[Coherence](https://www.npmjs.com/package/@posthog/coherence) by hand. Nothing
runs it automatically:

```sh
pnpm exec coherence spec --check
pnpm exec coherence run
```

## Deployment

Cloudflare Worker:

```sh
pnpm run deploy --dry-run
pnpm run deploy
```

GitHub Actions checks formatting, lint, types, and tests. Cloudflare Workers
Builds deploys `data.wazoo.dev` from `main` (see [CONTRIBUTING](CONTRIBUTING.md#cicd)).
Production and PR previews are the only deployed environments. QA (`data-qa.wazoo.dev`) was
retired and deleted on 2026-12-06.

### PR previews

Previews run on the `worlds-api-preview` Worker (`wrangler.preview.toml`),
which has its own D1 database (`worlds-api-preview`) and Vectorize index
(`worlds-api-preview-v1-metadata`, created like prod's), never prod's
(wazootech/workspace#99). Every preview shares them, so branch code runs with
write access to that data. The control-plane schema initialises itself on first
request. Previews have no cron trigger.

Cloudflare Workers Builds deploys `main` to the `worlds-api-preview` Worker on every
push. Only the production branch builds: builds for other branches would run
unmerged code with a token that can reach other Workers, so they stay off. Its
settings (the Worker's Settings, Builds): production branch `main`, root
directory `/`, build command empty (Wrangler bundles `src/index.ts`), deploy command
`npx wrangler@4 deploy -c wrangler.preview.toml`, non-production branch builds off.

A branch preview is uploaded by hand, signed in to the Wazoo Cloudflare account
with `wrangler login`. Workers Previews need Wrangler 4.135 or newer, so these
use `npx wrangler@4`:

- **Main** deploys itself. To redeploy it by hand, from an up-to-date `main`:
  `npx wrangler@4 deploy -c wrangler.preview.toml`. It serves
  `https://preview.data.wazoo.dev`, the data plane every API preview calls.
- **A branch**: `npx wrangler@4 preview -c wrangler.preview.toml --name <name>`.
  It prints `https://<slug>.preview.data.wazoo.dev`; Cloudflare picks the slug
  (the `main` Preview is `main-dino`). Browsers and scripts can reach it, but a
  Worker can't fetch another Worker's Preview (the request fails at Cloudflare
  before it reaches the Worker), so an API preview can't use it.

Check one with `/health` and `/ready`, or
`pnpm run health:local https://<slug>.preview.data.wazoo.dev` with the preview
admin key in `WORLDS_API_ADMIN_KEY`.

Secrets live in the Infisical `preview` environment, folder
`/worlds-api-preview`. The Infisical sync of the same name puts them on the
Worker (the main deployment). A Preview reads the Preview base config instead,
so after changing a value, copy it there too without printing it:

```sh
infisical run --env=preview --path=/worlds-api-preview --   node -e "process.stdout.write(process.env.WORLDS_API_ADMIN_KEY)" |
  npx wrangler@4 preview base-config secret put WORLDS_API_ADMIN_KEY -c wrangler.preview.toml
```

`WORLDS_API_ADMIN_KEY` there is preview-only and shared with
`wazoo-api-preview`. Add `EMBEDDING_KEK_V1` only to exercise BYOK embeddings,
with its own value.

## License

MIT. See [LICENSE](LICENSE).
