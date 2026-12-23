# Secret Registry

## Canonical source: Infisical

The canonical source for every runtime secret is the
[Infisical](https://infisical.com) project `wazoo-n-jx-j`. That project's
topology — its environments, folder layout, live inventory, the Cloudflare
Worker syncs, and the rule for where a new secret goes — is recorded in the
private ops home, `wazootech/memory` (`wiki/Infisical_(vault).md`); this file
records only how worlds-api consumes it.

- There is no `dev` environment in the vault. Local development brings its own
  resources: a gitignored `.dev.vars` copied from `.dev.vars.example`, holding
  values you choose yourself. Vault values are never copied into local files.
  The vault's environments are `prod` and `preview` (PR previews); `qa` is
  being removed with QA, which was retired on 2026-12-06.
- `.infisical.json` at the repo root is the committed project link
  (`workspaceId`, `defaultEnvironment: preview`, so a bare `infisical` command
  never reaches prod). It holds no secret values and is
  safe to commit. It replaces the interactive `infisical init` step.
- Deployed Worker secrets are owned by an **Infisical Cloudflare Workers Secret
  Sync**, configured in the Infisical dashboard (Project Integrations → Secret
  Syncs). `wrangler deploy` is plain and sets no secrets; provisioning happens
  continuously, independently of deploys.
- Secret **values** are never documented here or in any other file — only
  names, environments, owners, and rotation dates.

## worlds-api

| Secret                 | Infisical env | Prod Worker | QA Worker (legacy) | Preview Worker | Local dev   | Notes                                                                     |
| ---------------------- | ------------- | ----------- | ------------------ | -------------- | ----------- | ------------------------------------------------------------------------- |
| `WORLDS_API_ADMIN_KEY` | prod, preview | via sync    | retired            | via sync, preview-only value shared with `wazoo-api-preview` | own value   | Platform→data-plane admin key (`wzw_` prefix). Read by `src/env.ts` and accepted as `{ admin: true }` by `src/lib/auth.ts`, bypassing `api_keys`. |
| `EMBEDDING_KEK_V1`     | prod          | set (confirmed 2026-12-07) | retired | optional, own value, added to the preview folder only to exercise BYOK | own value | BYOK key-encryption key (worlds-api#1): base64 of 32 random bytes, one value per environment, QA and prod different. Required for embeddings: BYOK is the only embedding source and there is no mode switch, so this key is what turns it on. When absent the credential store fails closed (credential routes return 503, search stays keyword-only) and deploys are unaffected. Never rotate by overwriting: add `EMBEDDING_KEK_V2`; records re-wrap lazily on use; retire `_V1` only after a sweep. |
| `EMBEDDING_KEK_V2`     | prod          | rotation only | rotation only | n/a | n/a | Optional next KEK. Writes use the highest configured version. |

`EMBEDDING_KEK_V<n>` protects two kinds of keys: users' embedding keys, and the private
keys that sign requests to connected Cloudflare accounts. Each kind has its own derived key,
so neither can be opened as the other. A private key is encrypted again with the newest
version when it is next used. **Before you remove an old version**, check that no row of
`embedding_credentials` or `connection_keys` still has it as `kek_version`. A namespace whose
private key can't be opened loses access to its worlds until its user replaces the key.

Only `WORLDS_API_ADMIN_KEY` and the optional `EMBEDDING_KEK_V<n>` secrets are
consumed by this service. The name is canonical
platform-wide — it matches the vault, `wazoo-api`, and the console's registry.
It was previously `WORLDS_ADMIN_KEY` in this repo; that name is retired and will
not resolve. A Worker provisioned with only the old name has **no admin key**,
which looks identical to a failed credential re-seed.

### Non-secret configuration

`WAZOO_ENV`, `CORS_ORIGINS`, and the abuse
knobs (`SPARQL_*`, `MAX_IMPORT_*`, `RATE_LIMIT_*`) are configuration, not
secrets.

BYOK embedding configuration (worlds-api#1). BYOK is the only embedding
source: there is no mode switch. A deployment embeds only when
`EMBEDDING_KEK_V<n>` is a usable secret and the namespace has an active
credential; without a KEK the credential store fails closed (credential
routes 503, search keyword-only). Knobs, all unset by default:

- `EMBEDDING_DAILY_BUDGET` (default `20000`): texts one namespace may embed per
  UTC day across index and query operations, enforced in D1 before the provider
  is called.
- `EMBEDDING_REINDEX_MAX_CHUNKS` (default `5000`): texts one reindex call may
  embed.

Customer provider keys are never Worker secrets and are deliberately **not** in
the vault: they live envelope-encrypted (AES-256-GCM, AAD
`namespace|credential_id|provider`) in D1 under the KEK above. The platform's
own evaluation key would be a different kind of secret and belongs in the
vault, in a folder no Cloudflare Worker Secret Sync reads. None is stored
now: the `/ci` folder lived in the `qa` environment, which was deleted on
2026-12-07. See the vault record in `wazootech/memory`
(`wiki/Infisical_(vault).md`).

## Runtime delivery

| Target            | Path                                                                |
| ----------------- | ------------------------------------------------------------------- |
| Local dev         | `npm run dev` → `scripts/dev.mjs` → `wrangler dev`, reading your own gitignored `.dev.vars` (or shell variables, since `CLOUDFLARE_INCLUDE_PROCESS_ENV=true` makes Wrangler pass them into the Worker). No vault involvement. |
| QA Worker | Retired and deleted on 2026-12-06. Its Infisical Secret Sync to `worlds-api-qa` is to be removed. |
| Preview Worker    | Infisical Secret Sync (source `/worlds-api-preview`, env `preview`) → script `worlds-api-preview` (`wrangler.preview.toml`; Workers Builds deploys `main`, branches are uploaded by hand; wazootech/workspace#99). Its `WORLDS_API_ADMIN_KEY` is a preview-only value, the same one `wazoo-api-preview` sends, never the prod value. Workers Previews read the Preview base config instead, which is set from the same folder by hand (README, "PR previews"); a rotation updates both. |
| Prod Worker       | Infisical Secret Sync (project `wazoo-n-jx-j`, source `/worlds-api`, env `prod`) → script `worlds-api`. Deletion protection **on**. |
| Production deploys | Cloudflare Workers Builds, with a build token held by Cloudflare. GitHub Actions reads no vault secret and deploys nothing. `wrangler deploy` sets no Worker secrets; the Worker copy belongs to the sync. |

## Operational notes

- **Ordering mattered.** The rename to `WORLDS_API_ADMIN_KEY` landed in code
  first and the Secret Sync that publishes that name to Cloudflare was created
  after. Deploying to QA in the window between the two would have left the
  Worker with no admin key. Both halves are now done and verified.
- **Verify, don't assume.** `npx wrangler secret list` should show
  `WORLDS_API_ADMIN_KEY` on the prod Worker.
- **Rotation** is a vault edit: change the value in Infisical and let the sync
  push it. No Cloudflare command, no CI secret, and no deploy is required. The
  prod value must match what `wazoo-api` sends.
- **Deletion protection is on for both syncs.** Neither the QA nor the prod
  worlds-api sync will remove a secret from the Worker when it disappears from
  the source path. That is deliberate: the value is shared platform-wide, and an
  accidental removal would take the data plane's admin auth with it.
- **No long-lived copies remain.** The `WORLDS_ADMIN_KEY` and
  `WORLDS_API_ADMIN_KEY` GitHub secrets are retired: the Workers get the value via the sync, and
  CI needs no admin key. No workflow reads a deploy credential. The legacy
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` GitHub secrets were
  deleted on 2026-10-10, after a prod deploy succeeded on the vault token
  ([workspace-v1#184](https://github.com/wazootech-archive/workspace-v1/issues/184)); this
  repo has no GitHub Actions secrets.

## Single source of truth for `WORLDS_API_ADMIN_KEY`

The canonical value lives at the root of the shared `wazoo-n-jx-j` project,
environment `prod`. The `preview` environment holds a separate value in
`/worlds-api-preview` and `/wazoo-api-preview` only. The `/worlds-api` folder holds a **literal copy**
(checked 2026-10-18; it is not an Infisical reference), and the two Worker syncs
source from that folder. Rotating the key means editing root, `/worlds-api` and
`/wazoo-api` in the same environment. The preview and prod values differ by design.

An earlier arrangement kept a second literal copy in an isolated `worlds-api`
Infisical project that CI read directly. That project is retired as a source:
only the shared project is authoritative. Because Infisical references cannot
cross projects, collapsing the duplicate meant pointing this repo's CI at the
shared project (`INFISICAL_PROJECT_SLUG=wazoo-n-jx-j`) and adding the
`worlds-api-ci` identity to it as a viewer. The least-privilege control that
keeps that widening small is the CI fetch itself: `secret-name:
WORLDS_API_ADMIN_KEY` injects only that one key into the job. Per-secret role
scoping is not available on the current plan, so the identity's read scope is
broader than the fetch.

## Outstanding work

| #                                                                              | Action                                                                                       | Status          |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | --------------- |
| [#97](https://github.com/wazootech/worlds-api/issues/97)                      | Create this repo's Infisical machine identity and the `INFISICAL_MACHINE_ID` / `INFISICAL_PROJECT_SLUG` repository variables | **Closed** — identity `worlds-api-ci`, subject in the immutable `repo:wazootech@197434733/worlds-api@1299570979:ref:refs/heads/main` form |
| [#98](https://github.com/wazootech/worlds-api/issues/98)                      | Create the `worlds-api-qa` and `worlds-api-prod` Cloudflare Workers Secret Syncs, reusing the shared App Connection | **Closed** — both `Synced`, deletion protection on |
| [#99](https://github.com/wazootech/worlds-api/issues/99)                      | Delete the retired `WORLDS_ADMIN_KEY` and `WORLDS_API_ADMIN_KEY` GitHub Actions secrets      | **Closed** — neither name remains as a GitHub secret |
| [#100](https://github.com/wazootech/worlds-api/issues/100)                    | Commit and PR the uncommitted working copy                                                     | **Closed** — merged as #101 / #102 |
| [#80](https://github.com/wazootech/worlds-api/issues/80)                      | Scheduled QA canary `.github/workflows/smoke-qa.yml` (daily 06:00 UTC)                         | **Closed**; the workflow was removed in #199 (QA is no longer a maintained environment) |

### Remaining gap: the production deploy

**Resolved.** Production ran the cutover on 2026-10-05, following the runbook
added in commit `8caa8a2` ("docs: add the production worlds D1 reset
runbook"). Verified live read-only against `data.wazoo.dev`:

- `GET /health` → 200 `{"status":"ok"}`
- `GET /ready` → 200 `{"status":"ready"}`
- `GET /worlds` (no auth) → 401 — bearer-only, fail-closed
- `GET /worlds` (bearer `$WORLDS_API_ADMIN_KEY`) → 200 `{"worlds":[]}`
- D1 `worlds` PK is `world_id TEXT NOT NULL PRIMARY KEY`; schema version is 4
  (applied 2026-10-05 20:03:10).

The production reset followed the procedure in `docs/prod-d1-reset-runbook.md`.
This closes the schema gate only: later `main` pipeline runs can still fail on
unrelated deploy steps, so check the latest `ci` run before assuming a deploy.

Last audited: 2026-10-18
