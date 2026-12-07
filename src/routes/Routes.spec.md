# Routes

The HTTP surface: one registration per route family, each authorizing its caller before it reaches a world.

## invariants
- keys stay in their namespace: A key reaches a world only in its own namespace, and only its own world when it is scoped to one; every other request is refused before the world's data is read or written.
  over: every route the app's router registers under /worlds/:worldId, documented or not, called with a key from another namespace and a key scoped to another world, and with the owner's key
  via: keeps every world route to its own namespace and world
  because: every customer's world lives in one shared D1 database, so a route that skips the check lets one customer's key read or change another customer's world
  crossing: caller -> world-data
  entrances: world routes in src/lib
  kinds: read, credential
  checklist: scoped-reads declared as keys stay in their namespace
  checklist: redaction dismissed: a refused request returns only an error code and message, with nothing of the world in it
  checklist: capability-authorization declared as keys stay in their namespace
  checklist: revalidated-permission dismissed: each request is authorized as it arrives; whether a windowed reindex revalidates the key between windows was not examined in this pilot
  checklist: message-authenticity dismissed: callers present bearer tokens, not signed messages
  checklist: encrypted-storage dismissed: API keys are stored as sha256 digests, not encrypted values; BYOK credentials are not this invariant
  checklist: key-rotation-compatibility dismissed: API keys are revoked and reissued, never rotated in place
  checklist: separation-of-duties dismissed: no route has an approval policy with exclusive roles
