# Tests against a real Cloudflare account

`trial.test.ts` makes a World on a connected Cloudflare account, imports 700
facts, queries, searches and exports them, searches by meaning, rewinds the
database with Time Travel and deletes the World. Once set up, it needs no
sign-in.

`tests/real-trial-flow.test.ts` runs the same code against the real connector on
a local D1 on every pull request. It skips search by meaning and Time Travel,
which have no local form.

## One-time setup

Use a Wazoo login and a Cloudflare account that hold nothing else. The test
refuses a login that holds other Worlds.

1. Sign in to the Console as the trial login, connect the Cloudflare account and
   store an embedding key. Leave it connected.
1. Create a Console API token with `worlds.read`, `worlds.write` and
   `users.read`, and a Cloudflare API token that can edit D1 in that account
   only.
1. In this repository's Actions settings, set the secrets `WAZOO_TRIAL_TOKEN`
   and `TRIAL_CLOUDFLARE_API_TOKEN`, and the variables
   `TRIAL_CLOUDFLARE_ACCOUNT_ID` and `E2E_CLOUDFLARE` (`true`).

Until then the workflow is skipped.

## Still needs a person

Connecting, disconnecting, reconnecting, and bringing back a deleted database
all pass through Cloudflare's consent screen.
