# Lib

Shared platform code: authorization, the D1 access helpers, world SDK resolution, provenance, SHACL and inference settings, and request middleware.

## entrances
- world routes: an HTTP request to any /worlds/{worldId} route, which its handler authorizes through requireAccess before it reaches the world
  handler: requireAccess in auth.ts
  trust: caller

## invariants
- world SDK through getWorldSdk: The world SDK is created only in getWorldSdk, which scopes it to one world and meters its writes against the namespace budget.
  over: every TypeScript file under src, read for a call of the SDK factory createCloudflareWorldsSdk
  via: opens the world SDK only in getWorldSdk's file
  because: an SDK created anywhere else would skip the per-world scoping and the namespace write budget; the factory is a package export, so no chokepoint can name it, and this test stands in
  crossing: caller -> world-data
  kinds: read
  checklist: scoped-reads declared as keys stay in their namespace
  checklist: redaction dismissed: opening the store returns no output by itself
- writer from the key: A write to a world that keeps provenance is stamped with the writer of the key that made it, never a writer the request names.
  over: imports of every kind and SPARQL corrections, each sent with a writer the caller claims
  via: stamps an import with its key and source, whatever the caller claims
  because: provenance answers who changed a fact; a writer taken from the request would let any caller put another key's name on its writes
  crossing: caller -> world-data
  entrances: world routes
  kinds: identity
  checklist: capability-authorization declared as keys stay in their namespace
  checklist: canonical-encoding dismissed: the writer is the key's uid as stored, with no encoding to normalize
  checklist: identity-continuity dismissed: a revoked key keeps its uid as the writer; no identity succeeds another
