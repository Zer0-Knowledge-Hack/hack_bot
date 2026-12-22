-- The bot's OAuth client registration at the ClickUp MCP server, reused while
-- the server still remembers it.
CREATE TABLE clickup_clients (
  issuer TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  client_id TEXT NOT NULL,
  registered_at INTEGER NOT NULL,
  PRIMARY KEY (issuer, redirect_uri)
);

-- A connection in progress, one per Telegram user. The link's state and the
-- confirmation code are stored hashed; the PKCE verifier and then the tokens
-- are in `secret`, encrypted with PII_KEYRING.
CREATE TABLE clickup_pending (
  telegram_user_id INTEGER PRIMARY KEY,
  state_hash TEXT UNIQUE,
  code_hash TEXT,
  client_id TEXT NOT NULL,
  secret BLOB NOT NULL,
  key_version INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
