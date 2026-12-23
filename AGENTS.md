# Agent guidelines

This file overrides the workspace root AGENTS.md for repo-specific guidance.

## What this repo is

This repository contains the Worlds API service.

## How to work here

- In `src/`, use `@/` for imports that would traverse a parent directory.
  Keep same-folder imports relative (`./`).
- Wrangler bundles `src/index.ts` and resolves the aliases from `tsconfig.json`.
  The `dist/` output from `pnpm run build` retains aliases and is unsuitable for
  deployment or direct execution.

- Use `package.json` scripts as the source of truth for dev, build, typecheck,
  health, test, and formatting commands.
- Run `pnpm run typecheck` and `pnpm test` for service behavior changes when
  practical.
- Run health checks for API changes that affect runtime behavior. Health checks
  require `WORLDS_API_ADMIN_KEY`.
- Document environment variables and remote-service assumptions before
  finishing.
- Local development brings its own resources: values come from a gitignored
  `.dev.vars` (copy `.dev.vars.example`) or your shell, and are your own, not
  the platform's. The org vault has `prod` and `preview` (PR previews)
  environments; `qa` is being removed with QA, which was retired on
  2026-12-06. Never write vault secrets to disk.

## Cross-repo impact

- Production and the preview Worker's `main` deployment are the only
  auto-deployed environments. QA was retired and its
  Worker, D1 and Vectorize deleted on 2026-12-06. PR previews
  (`worlds-api-preview`: `main` deployed by Workers Builds, branches uploaded by hand) have their own preview-only D1 and
  Vectorize index; never bind a prod resource in `wrangler.preview.toml`.
  Cloudflare Workers Builds deploys every push to `main` after running the
  checks, then `post-deploy.yml` runs the canary, so a green `verify` on a pull
  request is not evidence that the change works live and merging **is**
  deploying. Say so explicitly in the PR body when you could not
  observe it.
- Changing an OpenAPI schema or the World contract regenerates the TypeScript
  client in the same PR: run `bun run generate` in `clients/typescript`
  (`client-ts.yml` fails otherwise). `wazoo-console` / `wazoo-cli` get the change
  only after a client version bump is merged and published. Name the required
  merge order in the PR.
- `clients/typescript` is the `@wazootech/worlds-client` package: its own Bun
  project with its own `AGENTS.md`, outside the server's pnpm, ESLint and
  Prettier setup.
- `CONTROL_PLANE_DDL` in `src/lib/d1-schema.ts` is the single source of truth
  for the control-plane schema. There is no `schema.sql`; do not reintroduce
  one or a second hand-maintained copy.
- A world's facts (quads, chunks, provenance, world_versions) can be in a
  database of the user's own: get it from `factStore(env, world)`. `getDb(env)`
  is for everything else. Lint and the types check this.
- Never hand-edit `openapi/openapi.json`. Regenerate it.
- The Worker admin key is provisioned by the Infisical Cloudflare Workers Secret
  Sync, not by a deploy. Rotating it is a vault edit; the canonical name is
  `WORLDS_API_ADMIN_KEY` (see `secret-registry.md`).

## Agent skills

This repo uses a lightweight skills/config scaffold under docs/agents/. The
canonical triage state labels are defined in docs/agents/triage-labels.md. For
how to file, label, and decide issues, follow docs/agents/issue-tracker.md.
Domain expectations live in docs/agents/domain.md.

## Code health

The `code-health` workflow enforces the family file-size standard on every pull
request: at most 120 lines of code per source file and 300 per test file,
counting neither blank, comment, nor import and re-export lines (including
multi-line ones). A file over its limit fails the check; split it along a real
seam instead of raising the limit. Generated, vendored, schema, snapshot and
fixture paths are exempt. The in-workflow allowlist is empty and may only
shrink. Split modules keep their original path as a re-export barrel, so
imports and the published OpenAPI document do not change.
