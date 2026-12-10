# Worlds API

The Worlds API Worker: per-namespace RDF worlds with SPARQL, import and export, search, inference, SHACL and provenance over one shared D1 database.

## trust levels
- caller (outside): any HTTP request, with or without a bearer token
- api-key: a request whose bearer token is a live namespace or world API key, verified by its sha256 in api_keys
- admin: a request whose bearer token equals WORLDS_API_ADMIN_KEY
- world-data: one world's quads, chunks and provenance rows in the shared D1 database
- control-plane: the worlds, api_keys and settings tables in D1
- provider (outside): what an embedding provider answers

## folded
- scripts: development, health and canary scripts run by hand or by CI, not part of the Worker
- src: the Worker entry (index.ts), the Hono app that wires middleware and routes (app.ts), and its bindings (env.ts)
