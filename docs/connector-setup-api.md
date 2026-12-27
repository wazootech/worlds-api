# Connector setup API

How `wazoo-api` ([#247](https://github.com/wazootech/wazoo-api/issues/247))
connects a user's Cloudflare account. `worlds-api` creates the keys, supplies the
connector's file and checks the result. `wazoo-api` does everything that needs
the user's Cloudflare sign-in. The connector itself is described in the
[connector protocol](connector-protocol.md).

All endpoints need the admin key, and are under
`/admin/namespaces/{namespace}/connections`. Errors have the usual
[form](errors.md). Each namespace has a rate limit of its own for these calls, so
people who connect at the same time don't use up each other's, or that of other calls.

| Endpoint                 | What it does                                    |
| ------------------------ | ----------------------------------------------- |
| `POST /`                 | Prepare a connection, an update or a new key    |
| `POST /{id}/activate`    | Check the uploaded connector and start using it |
| `GET /`                  | List the connections, without contacting them   |
| `GET /{id}`              | One connection, after asking its connector      |
| `POST /{id}/start-empty` | Give up the worlds of a lost database           |
| `DELETE /{id}`           | Forget its keys and stop using it               |

## The connection

```json
{
  "id": "con_4f0c...",
  "state": "active",
  "cloudflareAccountId": "...",
  "address": "https://wazoo-7c1e....example.workers.dev",
  "version": "0.1.0",
  "latestVersion": "0.2.0",
  "vectors": true,
  "worlds": 3,
  "deletedWorlds": 0,
  "storageId": "sto_...",
  "removedWorldIds": [],
  "oldWorkers": [],
  "createTime": "...",
  "activateTime": "...",
  "check": { "ok": true, "databaseBytes": 40960 }
}
```

- `state` is `prepared`, `active`, `blocked` or `disconnected`. While it is
  `blocked`, the database holds something that isn't ours, and no world in it is
  read or written.
- `oldWorkers` names the Workers of replaced keys whose deletion `wazoo-api` hasn't
  [confirmed](#activate). **Each one may still accept its old key**, so show the
  replacement as unfinished until the list is empty. A Worker that doesn't answer
  stays listed: it may only be over its daily limit.
- `address`, `version`, `vectors` and `activateTime` are missing until the first
  activation. Compare `version` with `latestVersion` to offer an update.
- `worlds` is the number of worlds that belong to it and are not deleted. `deletedWorlds`
  is the number of deleted ones that are not purged yet.
- `storageId` names the storage that new worlds are created in, once the connection was
  activated. It changes only when the worlds in it are given up. `GET /worlds/{id}` with the
  admin key has the `storageId` that this world was created under. No other key gets it.
- `removedWorldIds` names given-up worlds whose records you still have to
  [remove](#a-lost-database). It is usually empty.
- `GET /` returns `{ "connections": [...] }`, with the disconnected ones.
- Only `GET /{id}` and activation have `check`. When the connector can't be
  used, it is `{ "ok": false, "code": "..." }` with a code from the list below,
  and the request still returns 200.
- **No answer ever has a private key.**

A namespace has one connection per Cloudflare account, and at most one that isn't
`disconnected`. Worlds belong to a connection, never to the namespace's newest
one.

## Prepare

`POST /` with `{ "cloudflareAccountId": "...", "replaceKey": false }`

```json
{
  "connection": { "id": "con_4f0c...", "state": "prepared" },
  "name": "wazoo-7c1e...",
  "workerName": "wazoo-e05b...",
  "keys": "{\"k1\":\"...\"}",
  "worker": {
    "file": "connector.js",
    "content": "...",
    "sha256": "...",
    "version": "0.1.0",
    "compatibilityDate": "2026-07-18"
  }
}
```

- **Without the secret that protects private keys, it returns
  `503 CONNECTIONS_NOT_CONFIGURED`** and creates nothing. So prepare before anything is
  created in the user's account.
- Use `name` for the index, and `<name>-<8 random hex characters>` for each database,
  so that a restored database never clashes with a newer one. `name` is random but
  never changes, so a setup that failed halfway finds what it already made.
- The storage ID in the column `id` of the table `wazoo_connection` tells which
  database is the right one. wazoo-api reads it, so update it before renaming either.
- Use `workerName` for the Worker. It is random too, and changes only with the key.
- Upload `content` as it is, with `keys` as the variable `KEYS`. `sha256` is of
  its bytes in UTF-8.
- **Preparing again is safe.** The same Cloudflare account returns the same
  connection, name and keys, with the newest file. An active connection stays
  active, so this is also how an update starts.
- `replaceKey: true` returns a new key and a new `workerName`, for the same
  database. Asking again returns the same ones until they are activated. Use it
  too when the address leaked, because strangers can then use up the account's
  daily requests.
- After a disconnect, the same Cloudflare account gets its old connection back
  with a new key and `workerName`. The Worker from before is in `oldWorkers` until
  its deletion is confirmed.
- With another Cloudflare account, it returns `409 CONNECTION_EXISTS` while the
  earlier connection isn't `disconnected`. Remove that one first, also when it
  was only prepared.
- It returns `409 WORLDS_IN_OTHER_ACCOUNT` while worlds that are not deleted belong to
  the earlier connection. Lost worlds count, too.
- A deleted world in a disconnected account can't be restored while another account is
  connected. After its restore time, it is purged on our side only.
- One statement checks this and records the new connection. The statement that
  creates a world checks that its connection is still active. So a world made at
  that moment is never stranded.

## Activate

`POST /{id}/activate` with `{ "address": "https://...", "deletedWorkers": [...], "removedWorldIds": [...] }`.
Both lists are optional.

1. **The address** must be `https://<worker>.<subdomain>.workers.dev` and nothing
   more: no port, path, query, user name or other host. `<worker>` must be the
   `workerName` from preparing, or the one in use. Redirects are never followed, here or
   later.
1. **The connector** must answer a status request signed with the key of that Worker, and
   speak a protocol version that we know.
1. **The database** must be ours. The first activation writes the storage's ID
   into it. A later one must find the same ID there.

When all three pass, the connection uses this Worker and its key, and the private half
of the old key is erased. Otherwise nothing changes, and a connection that was active
keeps working as before.

Then `worlds-api` [compares the database](#what-may-be-in-the-database) with what our
setup creates. With anything else in it, the connection becomes `blocked` instead of
`active`, with `check.code` `DATABASE_CHANGED` and the names in `check.objects`. The
user removes them, or restores the database with D1 Time Travel, and activates again.

**The limits of a check:** 10 seconds in all, 16 KB of answer (64 KB for the
definitions), and no redirects. An
answer must be JSON and have the connector's header. `GET /{id}` keeps to the same
limits, and so does any other status request.

It returns `{ "connection": {...} }`. **To finish a key replacement:**

1. Delete the Workers in `oldWorkers`, with the same sign-in, but only those that
   setup tagged with this connection's ID. When that fails, the
   old key still works, for anyone who has it. Say so, and offer a retry, which
   needs a new sign-in.
1. Activate again, without a sign-in, with
   `{ "address": "https://...", "deletedWorkers": ["wazoo-..."] }`. `worlds-api`
   removes those names from `oldWorkers`, and compares the database once more, because
   the old key could still change it until then.

**`deletedWorkers` has only names that Cloudflare confirmed as deleted, or answered
404 for.** Unknown names are ignored. `worlds-api` never removes a name by itself. So a
Worker that the user deleted by hand stays listed until the next sign-in.

Activating again with the same address is safe. Right after an upload, an address
can take a moment to work, so retry `CONNECTOR_UNREACHABLE` for up to a minute.

| Code                    | HTTP | Meaning                                                                |
| ----------------------- | ---- | ---------------------------------------------------------------------- |
| `INVALID_ADDRESS`       | 400  | Not a `workers.dev` address as described above                         |
| `CONNECTION_NOT_FOUND`  | 404  | Not a connection of this namespace                                     |
| `DATABASE_LOST`         | 409  | The database is new, but this connection had one before                |
| `DATABASE_MISMATCH`     | 409  | The database is another storage: of another connection, or an old copy |
| `CONNECTOR_REFUSED`     | 502  | It answered, but doesn't accept our key                                |
| `CONNECTOR_UNSUPPORTED` | 502  | It speaks another protocol version                                     |
| `DAILY_LIMIT`           | 502  | Cloudflare says that the account used up its free daily requests       |
| `ROWS_READ_LIMIT`       | 502  | The account used up its free rows read of the day                      |
| `ROWS_WRITTEN_LIMIT`    | 502  | The account used up its free rows written of the day                   |
| `DATABASE_FULL`         | 502  | The database has reached D1's size limit                               |
| `STORAGE_FULL`          | 502  | All databases of the account together have reached D1's limit          |
| `CONNECTOR_UNREACHABLE` | 502  | No answer in time, one too large, a redirect, or not a connector       |

**A new sign-in doesn't help with the five limits.** The daily ones start again at 00:00
UTC. `check.code` in `GET /{id}` can be any of them, and any code that starts with
`DATABASE_` or `CONNECTOR_`. `DATABASE_CHANGED` and `DATABASE_UNREACHABLE` appear only
there. With `DATABASE_UNREACHABLE`, the connector answers, but its database doesn't: it was
probably deleted, or D1 has a disruption. An activation answers `CONNECTOR_UNREACHABLE` then. This request blocks
nothing by itself: only an activation does.

### What may be in the database

The check compares **the whole definition** of every table, index, trigger and view, as
`sqlite_master` has it. Names alone are not enough: a table with
`ON CONFLICT IGNORE` or an extra `CHECK` has the same columns, and loses writes without
an error. Only spaces, letter case outside quotes, quotes around names and
`IF NOT EXISTS` are ignored.

These objects are allowed, each with the definition that our code gives it:

| Object                                                                         | From                           |
| ------------------------------------------------------------------------------ | ------------------------------ |
| `quads`, `chunks`, `provenance`, `world_versions` and their indexes            | The engine                     |
| `chunks_fts` and the triggers `chunks_ai` and `chunks_ad`                      | The engine                     |
| `worlds_data_plane_schema`, `worlds_data_plane_setup`                          | The engine                     |
| `idx_chunks_world_quad`                                                        | `worlds-api`, for its deletion |
| `wazoo_pieces`, `wazoo_requests`                                               | The connector                  |
| `wazoo_connection`, with the storage's ID                                      | Activation                     |
| `chunks_fts_data`, `chunks_fts_idx`, `chunks_fts_docsize`, `chunks_fts_config` | SQLite, for `chunks_fts`       |
| Names that start with `sqlite_` or `_cf_`                                      | SQLite and D1                  |

- SQLite reserves `sqlite_`, and D1 refuses to create `_cf_` tables, so nobody can hide
  something under those names.
- **Older versions of ours** may differ in two ways: the order of a table's columns, and
  a missing `NOT NULL`. Both are allowed, but nothing else, such as another default,
  conflict rule, key or check.
- **The list comes from the code**, not from this table: from the statements that the
  engine, `worlds-api` and the connector really run. So an object of a later version is
  allowed as soon as that version is deployed. A test runs our whole setup and expects
  that nothing is reported.

## Remove

`DELETE /{id}` erases both halves of the keys and sets `disconnected`. It works
without the connector, changes nothing in the user's account, and is safe to
repeat. The Worker in the user's account still accepts the key it has, so tell them
to delete it if the key leaked. It returns the connection, so that `wazoo-api` can say what is left there.

`POST /admin/namespaces/{namespace}/delete`, which deletes an account, also
erases its connections and their keys. After it:

- `GET /` returns an empty list. Every call for one connection returns
  `404 CONNECTION_NOT_FOUND`, so a deletion can be repeated.
- Preparing returns `410 NAMESPACE_DELETED`. The statement that writes checks
  this, also in activation and `start-empty`, so a slow request can't make a
  connection for a user who no longer exists.
- For that, `worlds-api` keeps the namespace's ID, and nothing else about it.
- Its facts stay in the user's own database, because nobody can reach that any more. Tell
  the user that they can delete it there.

## A lost database

When the user deletes the database in Cloudflare, its facts are gone. Activation
with a new one returns `DATABASE_LOST` and marks the connection as lost, so a normal
reconnect can never drop worlds. When the user restores the database, `GET /{id}` or an
activation finds it again. In `GET /{id}`, `check` has the same code when the
connector works but its database is a new one.

Starting empty is a call of its own, after the user confirms it:

`POST /{id}/start-empty` with `{ "address": "https://...", "lostWorlds": 3 }`

- It makes the same checks as activation, but expects a database that isn't ours
  yet.
- `lostWorlds` is the connection's `worlds` that the user saw. With another number it returns
  `409 LOST_WORLDS_CHANGED` and changes nothing, so ask again.
- When the database is not lost, it returns `409 DATABASE_NOT_LOST`.
- When the database already has another storage's ID, it returns `409 DATABASE_MISMATCH`.
- It gives up all worlds of the connection, and activates it last. It returns
  `{ "connection": {...}, "removedWorldIds": [...] }`, with the worlds that were already
  deleted, too. None of them can be restored.
- **Repeat it when it fails or has no answer.** It goes on where it stopped, for any
  `lostWorlds`, and gives up nothing new.
- **Confirm the list:** remove your own records of these worlds, write the audit log, and
  send `removedWorldIds` with the next activation. Until then, every answer has them.
