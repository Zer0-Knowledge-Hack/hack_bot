-- One ClickUp login per Telegram user. `tokens` holds the access and refresh
-- tokens encrypted with PII_KEYRING. `version` changes on every write, so a
-- stale refresh never overwrites a newer login; `refresh_lease_until` lets
-- only one request at a time spend the single-use refresh token.
CREATE TABLE clickup_connections (
  telegram_user_id INTEGER PRIMARY KEY,
  client_id TEXT NOT NULL,
  tokens BLOB NOT NULL,
  key_version INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  version TEXT NOT NULL,
  refresh_lease_until INTEGER NOT NULL DEFAULT 0
);
