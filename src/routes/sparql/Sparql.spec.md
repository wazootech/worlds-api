# Sparql

SPARQL query and update on one world, classified as read or write before it runs.

## invariants
- update needs write scope: A SPARQL update of any form runs only for a key with the data:write scope; a read-only key is refused before the world is opened.
  over: every SPARQL update form (INSERT DATA, DELETE DATA, DELETE WHERE, INSERT and DELETE with WHERE, CLEAR, DROP) sent with a data:read key
  via: rejects SPARQL UPDATE from a data:read key before it runs
  because: a read-only key handed to a reader or a dashboard must never change or erase the world
  crossing: caller -> world-data
  entrances: world routes in src/lib
  kinds: credential
  checklist: capability-authorization declared as update needs write scope
  checklist: revalidated-permission dismissed: each request is authorized as it arrives; whether a windowed reindex revalidates the key between windows was not examined in this pilot
  checklist: message-authenticity dismissed: callers present bearer tokens, not signed messages
  checklist: encrypted-storage dismissed: API keys are stored as sha256 digests, not encrypted values; BYOK credentials are not this invariant
  checklist: key-rotation-compatibility dismissed: API keys are revoked and reissued, never rotated in place
  checklist: separation-of-duties dismissed: no route has an approval policy with exclusive roles
