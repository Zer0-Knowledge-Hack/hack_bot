## Decisions

- The bot is a public OAuth client of the MCP server (dynamic registration, PKCE S256), so the server can live in any account. A consumer key over a service binding was tried first and could not be deployed across accounts.
- Official `@modelcontextprotocol/client` (same version as the server) instead of a hand-written JSON-RPC client: protocol negotiation and Streamable HTTP parsing are not ours to maintain.
- One client per user and request, because the identity is the person's access token.
- Tokens are encrypted with the existing `PII_KEYRING`; no new secret. A lease in D1 serializes refreshes, since a reused refresh token revokes the login.
- A connection stays pending until the requester sends back the code the callback page shows.
- Server error text prefixes are the only failure contract the server offers; they are mapped in one place (`toDomainError`).
- Task creation reuses the natural-language confirmation store, so the existing compare-and-set consume gives at-most-once writes.
- The classifier can never set the destination list; the domain fills it from team settings.
