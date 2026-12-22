# MCP change previews

Deploy this Worker before enabling write tools in wazoo-api.
The platform owns confirmation tokens. It stores the exact change and revision.
The data plane checks the authenticated namespace, world and scopes on each call.

- `POST /worlds/:worldId/mcp` takes a structured `change`.
  Omit `revision` to preview with `data:read`.
- Supply the preview's `revision` to commit. This requires both `data:read`
  and `data:write`. A conflict requires a new preview.
- `update` and `delete` target exact RDF terms. Each targeted read must fit
  one export page. Inference can change additional facts, so these tools
  refuse worlds with inference enabled.
- `drop` marks a world deleted for the existing 30-day grace period.
  It leaves the facts intact.
- A guarded SDK instance belongs to one request. Its D1 batch checks the
  revision before applying the patch. A failed check rolls back the batch.
- Worlds with provenance enabled record `mcp` as the source. The key
  supplies the writer. The platform records the calling credential ID.
