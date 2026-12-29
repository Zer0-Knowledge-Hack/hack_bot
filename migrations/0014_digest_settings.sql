-- Daily DM digest settings and delivery idempotency (Phase 1).
-- Additive only: the previously deployed Worker never reads these tables.

CREATE TABLE team_digest_settings (
  team_id TEXT PRIMARY KEY REFERENCES teams(id),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  hour_utc INTEGER NOT NULL DEFAULT 9 CHECK (hour_utc BETWEEN 0 AND 23),
  updated_at INTEGER NOT NULL
);

CREATE TABLE user_digest_preferences (
  team_id TEXT NOT NULL REFERENCES teams(id),
  telegram_user_id INTEGER NOT NULL,
  opted_out INTEGER NOT NULL DEFAULT 0 CHECK (opted_out IN (0, 1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, telegram_user_id)
);

CREATE TABLE digest_deliveries (
  team_id TEXT NOT NULL REFERENCES teams(id),
  telegram_user_id INTEGER NOT NULL,
  utc_day TEXT NOT NULL CHECK (length(utc_day) = 10),
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, telegram_user_id, utc_day)
);
