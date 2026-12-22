## Why

The team manages work in ClickUp but the bot cannot reach it (issues #57-#60).

## What Changes

- `TaskTracker` port, and an MCP client adapter that logs each person in to `clickup-mcp` with OAuth.
- Connect/disconnect, own open tasks, and task creation with confirmation.
- New intents `list_my_tasks` (read) and `create_task` (mutate).
- Additive migrations `0007_clickup_oauth.sql`, `0008_clickup_connect.sql` and `0009_clickup_team_settings.sql`.

## Impact and rollback

The server needs `MCP_LOGIN_WORKSPACES` and `MCP_LOGIN_PROFILE=full`; the bot needs the `CLICKUP_MCP_URL` and `BOT_PUBLIC_URL` vars. To roll back, revert the Worker; the new tables are ignored by the previous version.
