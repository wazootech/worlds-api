# Connector protocol, version 1

The connector is a small Worker in a user's own Cloudflare account. It passes
data between `worlds-api` and that account's D1 database and Vectorize index
([#334](https://github.com/wazootech/worlds-api/issues/334), part of
[#331](https://github.com/wazootech/worlds-api/issues/331)).

| Part      | Where                                                                   | What it does                                                     |
| --------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Connector | The user's account                                                      | Checks the signature, runs what it is sent                       |
| Driver    | `worlds-api`                                                            | Signs requests, writes all SQL, splits and joins large transfers |
| Setup     | `wazoo-api` ([#247](https://github.com/wazootech/wazoo-api/issues/247)) | Creates, updates and removes the connector                       |

**The connector knows no Wazoo SQL, only its own two tables.** An update of the
connector needs the user to sign in to Cloudflare again, so everything that may
change is in the driver.

## Requests

HTTPS to the connector's own address. Bodies and answers are JSON in UTF-8,
except where text is named. Every endpoint needs a signature.

| Endpoint                                | Body                        | Answer                                          |
| --------------------------------------- | --------------------------- | ----------------------------------------------- |
| `GET /v1/status`                        | -                           | `{ protocol, version, vectors, databaseBytes }` |
| `POST /v1/read`                         | `{ statements, text? }`     | `{ results }`, or text                          |
| `POST /v1/write`                        | `{ statements, transfer? }` | `{ results }`                                   |
| `PUT /v1/transfers/{transfer}/{number}` | Text                        | `{ stored: true }`                              |
| `POST /v1/vectors/query`                | `{ vector, options }`       | `{ matches, count }`                            |
| `POST /v1/vectors/get`                  | `{ ids }`                   | `{ vectors }`                                   |
| `POST /v1/vectors/upsert`               | `{ vectors }`               | `{ mutationId }`                                |
| `POST /v1/vectors/delete`               | `{ ids }`                   | `{ mutationId }`                                |

- `statements` is `[{ "sql": "...", "args": [...] }]`. They run as one D1
  batch: all or none, and all see the database at one moment.
- An argument is a string, a number, `null`, or `{ "base64": "..." }` for bytes.
- `results` has one `{ results, meta }` per statement, as D1 returns them.
- `vectors` in the status says whether an index is connected.
- The vector endpoints take and return what the
  [Vectorize binding](https://developers.cloudflare.com/vectorize/reference/client-api/)
  does.

Every answer from the connector has the header `X-Wazoo-Connector` with its
version. An answer without it comes from Cloudflare, for example when the
account is over a daily limit, or from something else at that address.

## Signing

Each connection has its own Ed25519 key pair. Our side keeps the private key.
**The connector has only the public key, so nothing in the user's account can
sign a request.**

| Header              | Value                                                                       |
| ------------------- | --------------------------------------------------------------------------- |
| `X-Wazoo-Key`       | The key's ID                                                                |
| `X-Wazoo-Request`   | The request ID: time in milliseconds (13 digits), `-`, 32 random hex digits |
| `X-Wazoo-Body`      | SHA-256 of the body's bytes, in lowercase hex. An empty body has one too    |
| `X-Wazoo-Signature` | Signature of the text below, in base64url without padding                   |

The signed text is these seven lines, joined by `\n`, without one at the end:

```text
wazoo-connector-v1
POST
wazoo-1a2b3c.example.workers.dev
/v1/write
k1
1766500000000-00112233445566778899aabbccddeeff
<X-Wazoo-Body>
```

They are: the name of this scheme, method, host, path, key ID, request ID and
checksum of the body. The host has the port only when it isn't the default one.
A request with a query string is refused.

The connector checks the headers, the time and the signature **before** it reads
the body, so a stranger's request costs almost nothing. Then it compares the
body with its checksum, and checks the time again, because a body can arrive
slowly.

### Clocks and replays

- A request ID is valid for 5 minutes before and after the connector's own time.
  Both sides run on Cloudflare, so a larger difference is an error
  (`REQUEST_EXPIRED`), not something to correct.
- **A write happens at most once.** `/v1/write` stores its request ID in the
  same batch. A repeated ID changes nothing and returns `ALREADY_APPLIED`.
- **So a write without an answer can be sent again**, with the same ID and body,
  while the ID is valid. `ALREADY_APPLIED` then means that it had worked.
- **After `UNKNOWN` or no answer, ask again with the same ID.** A new ID could do the
  write twice.
- Repeat it for less than 5 minutes. A later `REQUEST_EXPIRED` doesn't say
  whether the first one had worked.
- Later writes delete IDs that are over 6 minutes old. **The statement that stores
  an ID also refuses one over 5 minutes old.** Both use the database's clock, so a
  write that waited, for its body or in the database's queue, can't happen again
  after its ID was deleted.
- Pieces and vector changes give the same result when repeated. A replayed read
  or vector change is possible for 5 minutes, but only for someone who can
  already read our encrypted traffic.

### Keys

- The public keys are in the variable `KEYS`: `{ "k1": "<32 bytes, base64url>" }`.
  An ID is 1 to 32 letters, digits, `-` or `_`, and is never used again.
- **`worlds-api` creates the pair and keeps the private key**, encrypted with a key
  derived from the secret that also protects embedding keys (`EMBEDDING_KEK_V<n>`).
  The two uses can't open each other's keys. `wazoo-api` only ever sees the public one.
- **To replace a key:** deploy a second connector for the same database, with a new
  random name and only the new key. Switch `worlds-api` to it, then delete the old
  one. The connection works at every step.
- **The old key works until the old connector is deleted.** Until then, the
  replacement counts as unfinished.
- **This needs a new Cloudflare sign-in from the user**, as any update does,
  because we keep no lasting access (decided 2026-12-23).
- The user can end our access at once, by deleting the connector.

### What a leaked key gives

Full access to that one database and index: reading, changing and deleting. The
connector doesn't limit the SQL, because it can't tell ours from someone else's.

- **It can last longer than the key.** Someone can leave a trigger or a view in the
  database that changes what we write later, with the new key too. So after a
  replacement, `worlds-api` [checks the database](connector-setup-api.md#activate)
  for anything that isn't ours. It can't tell which facts were changed.
- **It can use up the account's daily limits** for requests and for D1, and its
  storage. These are shared with everything else in that Cloudflare account.

What stops it there:

- The connector has no other bindings, no Cloudflare token and no secret.
- It makes no requests of its own.
- It can't change its own code or keys.
- D1 refuses `ATTACH`.
- The host and key are signed, so a request works for one connector only.

So the database must be a new one that holds nothing else. D1's
[Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) can
restore it to an earlier moment.

## Large transfers

Both directions use one table. The connector creates its tables when they are
missing.

```sql
CREATE TABLE wazoo_pieces (transfer TEXT NOT NULL, number INTEGER NOT NULL,
  checksum TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (transfer, number)) WITHOUT ROWID;
CREATE TABLE wazoo_requests (id TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID;
```

A transfer ID has the form of a request ID. Numbers start at 0.

### Import

1. Send each piece, in any order and up to six at a time. A piece is text that
   the connector doesn't read: normally a JSON list of rows, up to 125 KB
   of ASCII text.
1. Commit with one `/v1/write` that has
   `"transfer": { "id": "...", "pieces": 8 }`. Its statements copy the rows with
   `INSERT INTO quads (...) SELECT value->>0, ... FROM wazoo_pieces, json_each(body)`
   and `WHERE transfer = ? AND number = ?`.

- **Everything or nothing:** when any piece is missing, the commit fails with
  `TRANSFER_INCOMPLETE` and changes nothing. When it succeeds, the same batch
  deletes the pieces.
- **Repeated:** the same piece again changes nothing. A different body under the
  same number returns `PIECE_CONFLICT`.
- **Corrupted:** `CHECKSUM_MISMATCH`, and nothing is stored. Send it again.
- **To continue** after a failure, read which numbers are there:
  `SELECT number FROM wazoo_pieces WHERE transfer = ?`.
- Bytes inside a piece are hex text, and the SQL reads them with `unhex()`.

**A small write goes directly**, as one `/v1/write` without pieces: up to 50 statements
and 100,000 characters, with at most 15,000 bytes before encoding. That is two
vectors of 1,536 numbers. The connector has to parse and decode `base64`, which costs much
more CPU than a piece that it only passes on. So an import of three or more facts with
vectors sends a few small pieces first, and one of text usually sends none.

**With any character outside ASCII, the limit is half,** in bytes of UTF-8: 62,500 for a piece
and 50,000 for a small write. One such character, like a curly quote, makes every byte cost
the connector up to twice as much CPU.

**A row too long for one piece** has a statement of its own, with its values as pieces. An
import of 5 MB can have about 80 of these, which makes about 170 statements in the last write.

**A failed piece never leaves a write in doubt**, because it changes no facts. So the driver
treats `UNKNOWN` for a piece like no answer. Only the write that uses the pieces can be
unknown.

### Large results

The database writes the JSON, so that the connector doesn't have to.

- **Up to about 500 KB:** `/v1/read` with `"text": true`, and one statement that
  returns one text, for example with `json_group_array`. The answer is that text
  as it is. No row returns `NOT_FOUND`.
- **Larger:** one `/v1/write` stores the whole result as numbered pages in
  `wazoo_pieces`, with one `INSERT ... SELECT`. Then each page of about 200 KB is
  read as text, up to 80 of them, and all are deleted at the end.

**When one text reaches the CPU limit,** the driver doesn't ask for it again, and reads the
result in pages. This is most likely with characters outside ASCII: as measured on a laptop,
one of them makes a long text cost up to twice as much CPU.

**Pages stay correct while someone else writes**, because one statement stores
them all, from one moment. Reading them doesn't look at the facts again.

### Abandoned pieces

A transfer lasts 1 hour after the time in its ID. Later, its pieces are refused
and can't be committed. Every write and status request deletes expired pieces.
This needs no scheduled job in the user's account. When nothing is sent any
more, some can stay until the next status request, so `worlds-api` should ask
for the status of each connection daily.

## Errors

`{ "error": { "code": "...", "message": "..." } }`

| Code                  | HTTP | Meaning for the driver                                               |
| --------------------- | ---- | -------------------------------------------------------------------- |
| `INVALID_REQUEST`     | 400  | A mistake in the driver                                              |
| `UNAUTHORIZED`        | 401  | Missing or wrong signature, or unknown key                           |
| `REQUEST_EXPIRED`     | 401  | The request ID's time is too far off. `now` has the connector's time |
| `NOT_FOUND`           | 404  | No such endpoint, or a text read without a row                       |
| `ALREADY_APPLIED`     | 409  | This write was done before                                           |
| `TRANSFER_INCOMPLETE` | 409  | Pieces are missing or expired                                        |
| `PIECE_CONFLICT`      | 409  | Another body has this number                                         |
| `TOO_LARGE`           | 413  | The body is over the limit                                           |
| `CHECKSUM_MISMATCH`   | 422  | The body was changed on the way                                      |
| `DATABASE_ERROR`      | 500  | D1 refused a statement. See below                                    |
| `UNKNOWN`             | 503  | D1 gave no clear answer: a write may have happened. See below        |
| `VECTOR_ERROR`        | 500  | Vectorize refused, with its error number if it gave one              |
| `INTERNAL`            | 500  | Anything else, without details                                       |
| `NO_VECTOR_INDEX`     | 501  | No index is connected                                                |
| `ROWS_READ_LIMIT`     | 503  | The free plan's rows read are used up until 00:00 UTC                |
| `ROWS_WRITTEN_LIMIT`  | 503  | The free plan's rows written are used up until 00:00 UTC             |
| `DATABASE_FULL`       | 507  | The database has reached D1's size limit                             |
| `STORAGE_FULL`        | 507  | The account's databases together have reached D1's storage limit     |

**Error texts never repeat D1's or Vectorize's own**, because those can contain an
argument, and so a fact. `DATABASE_ERROR` says `The database refused a statement`,
except for these, which the engine reads: `no such table: <name>`,
`no such column: <name>` if the name is in the SQL that was sent,
`table <table> has no column named <name>`, and `<kind> constraint failed: <names>`.

After a failed write, the connector looks in its tables to tell `ALREADY_APPLIED`,
`REQUEST_EXPIRED` and `TRANSFER_INCOMPLETE` apart. It doesn't use D1's message for
that, because a statement could imitate it.

**`DATABASE_ERROR` and the four limits are certain: nothing was written.** D1 undoes the
whole batch when a statement fails, and the look finds no request ID. After any error
that isn't SQLite's or a limit, such as a lost connection to D1, or when that look fails
too, the answer is `UNKNOWN`. It has `limit` with the limit's code if one was reached.

This holds for one try. An earlier try of the same write that got no answer may still be
running, and then a limit says nothing about that one.

The connector knows the limits by the words in
[Cloudflare's list](https://developers.cloudflare.com/d1/observability/debug-d1/#error-list).
Other words are `UNKNOWN`. Cloudflare lists none for Vectorize, so those stay
`VECTOR_ERROR`.

An answer from Cloudflare itself says nothing about whether a write happened
either. Send it again with the same request ID.

## Limits

| What                     | Limit                         | Reason                              |
| ------------------------ | ----------------------------- | ----------------------------------- |
| Request body             | 1,000,000 bytes               | A piece is one D1 row, at most 2 MB |
| Piece                    | 125,000 bytes, or 62,500      | The most CPU of all requests        |
| Text answer              | About 500 KB, never over 2 MB | 2-3 ms of CPU; D1's longest text    |
| Page of a large result   | About 200 KB                  | Less CPU than one long text         |
| JSON answer              | About 100 KB (estimated)      | The connector converts these itself |
| Statements in a batch    | About 100 (estimated)         | 201 took 2-4 ms of CPU              |
| Parameters per statement | 100                           | D1                                  |
| Bytes in a direct write  | 15,000 before encoding        | See [Import](#import)               |
| Vectors read by ID       | 10                            | 20 take about 80% of writing 20     |
| Vectors written          | 10                            | About 20 took 9-11 ms of CPU        |

The first is checked. The driver keeps to the others, so that a request fits
in the 10 ms of CPU of Workers Free. The CPU times are from
[#331](https://github.com/wazootech/worlds-api/issues/331#issuecomment-7980207090),
on our own account. **They still need checking on a real Workers Free account.** The
limits for bytes and for vectors read come from a measurement of the connector on a rented
virtual machine, not on Cloudflare.

### When vectors take too much CPU

Cloudflare then answers instead of the connector, with its error 1102. The driver calls
this `CPU_LIMIT`.

- **Reading, writing or deleting several vectors:** the driver doesn't repeat the request
  at the same size. It halves the batch and sends both halves, down to one vector. The rest
  of the same operation goes in the smaller size too. The next operation starts with the
  sizes above.
- **This is safe**, because vector changes give the same result when repeated.
- **One vector, or a search:** repeated up to twice, after 0.2 and 1 seconds. Then the
  operation fails, and nothing more of it is sent.
- **The number of requests is limited**, because each counts toward the account's daily
  requests. In the worst case each vector has a request of its own, repeated as above.
  Before that, finding a size that works takes at most this many failed requests:

  | Operation                       | Failed requests          |
  | ------------------------------- | ------------------------ |
  | Write or read any number        | 4                        |
  | Search with a filter            | 20: 5 reads, in parallel |
  | Delete 100, as our cleanup does | 7                        |
  | Delete 500, as the SDK does     | 9                        |

  These count only `CPU_LIMIT`. A lost answer adds repeats of its own.

- **`/v1/read` and `/v1/write` are never split.** They are repeated whole, with the same
  request ID.

## Privacy

- The connector writes no logs, and catches every error so that Cloudflare
  doesn't log one. Facts must always be arguments, never SQL text, because an
  error can name a table or column from the SQL.
- Addresses contain only IDs. Cloudflare's own request logs show the address and
  headers, never the body. Setup turns these logs off.

## The file

`worlds-api` embeds the built connector and hands it to `wazoo-api`, with its
version and hash, through the [setup API](connector-setup-api.md). It is not
published anywhere, so the driver and the file always come from one deployment.

## What setup must do

- Create a new database, and an index if the user allows it: 1,536 dimensions,
  cosine, with metadata indexes on `world_id` and `model_key` before the first vector.
- Upload one file as a module Worker, with a random part in its name, so that
  strangers can't guess the address and use up the user's daily requests. When
  an address leaks, replace the key: the new connector has another address.
- Bindings: `DB` (D1), `VECTORS` (Vectorize, optional), `KEYS` (plain text).
  Nothing else, and no compatibility flags.
- Turn on the `workers.dev` address. Turn off preview addresses and logs.
- Check with `GET /v1/status` before showing the connection as ready.

## What the driver must do

The user controls the connector, so its answers are not trusted.

- Send only to the address that passed
  [activation](connector-setup-api.md#activate), and follow no redirects.
- Send a `User-Agent` with our name. `workers.dev` refuses some default ones.
- Stop reading an answer that is larger than expected, and set a time limit.
- Send statements that can write only to `/v1/write`. `/v1/read` doesn't check
  this, and has no protection against repeats.
- Never log a private key, a body, or an answer.

### When a write has no answer

1. The driver asks again with the same request ID, after 0.2, 1, 3 and 8 seconds. Mostly
   this tells whether the write was done, and the user notices only a slower request.
1. After that, about 12 seconds when each try fails at once, the request fails with
   `503 SERVICE_UNAVAILABLE` and `"retryable": false`: "The connected Cloudflare account
   that stores this world did not say whether it did this write. Check the world before you
   repeat it." When it is sure that nothing was written, `retryable` is `true`.
1. **To find out, the user looks for facts of the import**, with a query. An import of up to
   about 600 facts is stored whole or not at all, so one fact is enough. A larger one is
   stored in several steps, so a part of it can be there: count its facts.
1. **Or they import the same data again, which is safe.** It adds only what is missing. The
   exception is blank nodes, which get new names in each import. To keep their names, send
   N-Quads or N-Triples with the same `document` name both times.
1. **An import that replaces a world's facts is different when it is large:** the world can be
   empty or incomplete until the import is repeated.

## Whose database it is

The Worker can be bound to another database at any time, for example by a setup after the
user deleted ours. So `wazoo_connection` holds the ID of the storage, and each world has the
ID of the storage it was created in. The driver compares them in every read and write of
the database:

- **A write** starts with a statement that fails when the ID is another one. The whole batch
  is undone then, so it is sure that nothing was written.
- **A read** also returns the ID. So a new database never looks like an empty world, and an
  export of it is never a complete backup.
- This costs one row read for each request, and no request of its own.
- Pieces and vector calls don't check it. A piece has no effect until a write uses it. A
  vector hit counts only if the database has its fact, and vectors are stored only after a
  write.
- D1 Time Travel brings the ID back with the facts, so a restored database simply works.
  The version of each world goes back too, so an old export `ETag` can match other facts later.
- When worlds are given up, the storage gets a new ID. So an old copy that comes back later,
  or a late write for a given-up world, is refused.

## Changes

`protocol` goes up when an old driver can't use a new connector. Anything that
only adds keeps the number and changes `version`. The driver supports every
protocol number that is still connected.
