# Worlds API errors

Application errors include `error.code`, `error.message`, and `error.retryable`.
Use the code for program logic and the message for diagnostics. Treat a missing
`retryable` field or an unknown code conservatively, including responses from older
deployments or intermediaries. For health and readiness probes, the code and
retry hint are top-level fields beside the existing diagnostic string.

When `retryable` is true, use bounded backoff and wait at least the number of
seconds in `Retry-After` when that header is present. A write whose response
never arrived may already have been applied. Check the resulting state before
resending it, or replay only when the operation is safe to repeat.

| Code | HTTP | Retryable | What to do |
| --- | --- | --- | --- |
| `CONCURRENT_WRITES` | 409 | true | Retry with bounded backoff. The attempted write was aborted. |
| `EMBEDDING_BUDGET_EXCEEDED` | 429 | false | Wait for the namespace's daily embedding budget to reset at 00:00 UTC. |
| `EMBEDDING_CREDENTIAL_REQUIRED` | 409 | false | Store an active credential for the chosen model's provider. |
| `EMBEDDING_FAILED` | 502 | Depends on reason | Check reason. Retry provider timeouts, rate limits, and outages with bounded backoff. Fix the credential, request, or vector configuration for other reasons. |
| `EMBEDDINGS_NOT_CONFIGURED` | 503 | false | Ask the operator to enable embeddings for this deployment. |
| `FORBIDDEN` | 403 | false | Use a key with the required namespace, world, and scopes. |
| `INFERENCE_NOT_ENABLED` | 409 | false | Enable inference on the world before backfilling. |
| `INFERENCE_SIZE_GUARD` | 422 | false | Reduce the work per request or disable inference temporarily to make the world smaller. |
| `INFERENCE_UNAVAILABLE` | 409 | false | Ask the operator to finish provisioning inference for the world. An export with `includeInferred=true` works without it. |
| `INTERNAL` | 500 | false | Reconcile state before retrying a write. Report persistent failures. |
| `INVALID_ARGUMENT` | 400 | false | Correct the request using the error message. When `reason` is `VECTORS_UNUSABLE`, move the facts without their vectors and reindex the new world, or reindex the world that you export first. |
| `INVALID_SHAPES` | 422 | false | Fix the world's SHACL shapes before resubmitting the write. |
| `NOT_FOUND` | 404 | false | Check the route or resource identifier and the resource's lifecycle state. |
| `PAYLOAD_TOO_LARGE` | 413 | false | Send a smaller payload or split the import. When `reason` is `STORAGE_LIMIT_EXCEEDED`, the write would pass the limit of the world, or of the account's worlds together, and nothing was stored. Write less, delete facts first in a request of their own, or ask for a higher limit. Reads, exports and deletes still work. A deleted world counts until it is purged, after 30 days; to free its space sooner, restore it, delete its facts, and delete it again. |
| `PROVENANCE_NOT_ENABLED` | 409 | false | Enable provenance on the world before reading it. |
| `QUERY_TIMEOUT` | 504 | false | Reduce the query's work. Check state before replaying an update. |
| `QUERY_TOO_LARGE` | 400 | false | Reduce the query size, intermediate work, or result size. |
| `RATE_LIMITED` | 429 | true | Wait for the Retry-After header before retrying. |
| `SERVER_BUSY` | 503 | true | Wait for the Retry-After header before retrying. The request did not run. |
| `SERVICE_UNAVAILABLE` | 503 | true | Retry the health or readiness probe with backoff. |
| `SHACL_LIMIT_EXCEEDED` | 422 | false | Split the write into smaller requests. |
| `SHACL_VIOLATION` | 422 | false | Correct the data to satisfy the world's shapes. |
| `UNAUTHORIZED` | 401 | false | Supply a valid bearer token. |
| `UNSUPPORTED_CONTENT_TYPE` | 415 | false | Send the request body as application/json. For an import, use a supported `contentType` in it. |
| `UNSUPPORTED_FORMAT` | 400 | false | Choose a supported export format. N-Triples can't hold named graphs: use N-Quads or TriG. |
| `UNSUPPORTED_QUERY_KIND` | 400 | false | Use SELECT, ASK, or SPARQL UPDATE. |
| `WORLD_RESTORE_BLOCKED` | 409 | false | Check the world's deletion state. A world whose purge has started cannot be restored. |
| `WRITE_BUDGET_EXCEEDED` | 429 | false | Wait for the database write budget to reset at 00:00 UTC or ask for a higher budget. |

Only the admin endpoints that connect a Cloudflare account return these:

| Code | HTTP | Retryable | What to do |
| --- | --- | --- | --- |
| `CONNECTIONS_NOT_CONFIGURED` | 503 | false | Ask the operator to set the secret that protects connection keys. Nothing was created. |
| `NAMESPACE_DELETED` | 410 | false | Stop. The account no longer exists. |
| `CONNECTION_NOT_FOUND` | 404 | false | List the connections of the namespace. |
| `CONNECTION_EXISTS` | 409 | false | Remove the other connection of this namespace first. |
| `WORLDS_IN_OTHER_ACCOUNT` | 409 | false | Reconnect the earlier Cloudflare account, or delete its worlds first. |
| `INVALID_ADDRESS` | 400 | false | Send the workers.dev address of the Worker that was prepared. |
| `CONNECTOR_REFUSED` | 502 | false | Upload the connector again with the `keys` from preparing. |
| `CONNECTOR_UNSUPPORTED` | 502 | false | Update the connector with the newest file. |
| `CONNECTOR_UNREACHABLE` | 502 | true | Retry with backoff for up to a minute after an upload. Then check the address. |
| `DAILY_LIMIT` | 502 | false | Wait until 00:00 UTC, or move the Cloudflare account to a paid plan. |
| `ROWS_READ_LIMIT` | 502 | false | The free rows read of the day are used up. Wait until 00:00 UTC, or move the Cloudflare account to a paid plan. |
| `ROWS_WRITTEN_LIMIT` | 502 | false | The free rows written of the day are used up. Wait until 00:00 UTC, or move the Cloudflare account to a paid plan. |
| `DATABASE_FULL` | 502 | false | Delete worlds or facts, or move the Cloudflare account to a paid plan. |
| `STORAGE_FULL` | 502 | false | Delete databases in the Cloudflare account, or move it to a paid plan. |
| `DATABASE_LOST` | 409 | false | Restore the database within 7 days after it was deleted, or start with an empty one after asking the user. |
| `DATABASE_MISMATCH` | 409 | false | Use a database that no other connection has used, or restore the newest copy. |
| `DATABASE_NOT_LOST` | 409 | false | Activate the connection as usual. |
| `LOST_WORLDS_CHANGED` | 409 | false | Show the new number of worlds, and ask the user again. |
