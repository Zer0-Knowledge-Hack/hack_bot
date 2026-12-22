-- ClickUp notifications (issue #65). Additive only: the previously deployed
-- Worker never reads these tables.
CREATE TABLE clickup_webhooks (
  team_id TEXT PRIMARY KEY REFERENCES teams(id),
  webhook_id TEXT NOT NULL UNIQUE,
  secret BLOB NOT NULL,
  key_version INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  list_id TEXT NOT NULL,
  thread_id INTEGER NOT NULL,
  admin_telegram_user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- Changes already announced, so a redelivery stays silent.
CREATE TABLE clickup_webhook_events (
  webhook_id TEXT NOT NULL,
  history_item_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (webhook_id, history_item_id)
);
