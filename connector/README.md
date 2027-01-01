# Connector

The small Worker that runs in a user's own Cloudflare account and lets Wazoo
store their facts there. [The protocol](../docs/connector-protocol.md) says what
it does, and [the setup API](../docs/connector-setup-api.md) how it gets there.

- It has no dependencies, logs nothing and sends no requests.
- Build one file, `connector/dist/index.js`: `pnpm run build:connector`. This
  deploys nothing.
- Test on a local D1: `pnpm exec vitest run connector/tests`.
- Raise `version` in `package.json` with every change to `src/`, then run
  `pnpm run embed:connector`. The Console offers an update only for another
  version, so without it, connected accounts keep the old code. CI checks this
  (`scripts/connector-version.mjs`).
