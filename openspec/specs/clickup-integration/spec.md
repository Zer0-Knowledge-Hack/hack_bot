# ClickUp Integration Specification

## Purpose

Lets team members act on ClickUp from Telegram, each with their own ClickUp account, through a `TaskTracker` port.

## Requirements

### Requirement: Isolated per-user tracker access

The domain MUST reach ClickUp only through the `TaskTracker` port. The bot MUST be a public OAuth client of the ClickUp MCP server (dynamic client registration, PKCE S256), and every request MUST carry the access token of the Telegram user that sent the update, never an identity taken from message text. Only a fixed list of tools MUST be called. Tokens MUST be stored encrypted with `PII_KEYRING` and MUST NOT be logged.

#### Scenario: Not configured
- **WHEN** the MCP server URL or the bot public URL is missing or not HTTPS
- **THEN** ClickUp is disabled
- **AND** every other command keeps working

#### Scenario: Concurrent requests with an expired token
- **WHEN** two requests of one user need a new access token
- **THEN** the refresh token is spent only once

#### Scenario: Refused login
- **WHEN** the server refuses the refresh token or the access token
- **THEN** the user is reported as not connected

#### Scenario: Distinct failures
- **WHEN** the user is not connected, the server is rate limited or it is unavailable
- **THEN** the system raises a distinct domain error for each
