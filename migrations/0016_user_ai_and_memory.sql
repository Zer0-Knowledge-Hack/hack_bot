-- Per-user Workers AI credentials, explicit user memory/skills, team baseline,
-- per-repo extra pre-filter paths, per-user GitHub OAuth connections, and
-- on-demand PR triage verdicts (Phase 3).

-- Encrypted per-user Cloudflare Workers AI credentials.
-- AAD = `ai_connections|{telegram_user_id}|credentials`.
CREATE TABLE user_ai_connections (
  telegram_user_id INTEGER PRIMARY KEY,
  credentials BLOB NOT NULL,
  key_version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Short-lived one-time tokens for the HTTPS `/ai/connect` onboarding form.
-- Only SHA-256 hex hashes are stored; `used_at` enforces single-use atomically.
CREATE TABLE user_ai_connect_tokens (
  telegram_user_id INTEGER PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);

-- Explicit per-user review preferences, criteria, and uploaded `.md` skill.
-- Enforced in application logic to <= 8192 UTF-8 bytes total per user.
CREATE TABLE user_triage_memory (
  telegram_user_id INTEGER PRIMARY KEY,
  preferences TEXT NOT NULL DEFAULT '',
  criteria TEXT NOT NULL DEFAULT '',
  skill_md TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

-- Team-wide baseline review criteria managed by team admins.
CREATE TABLE team_triage_baseline (
  team_id TEXT PRIMARY KEY REFERENCES teams(id),
  criteria TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

-- Optional per-repo extra sensitive pre-filter paths (JSON string array).
CREATE TABLE repo_triage_rules (
  team_id TEXT NOT NULL REFERENCES teams(id),
  repo TEXT NOT NULL CHECK (repo = lower(repo)),
  extra_sensitive_paths TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, repo)
);

-- Verified per-user GitHub OAuth connections (AES-GCM+AAD encrypted).
-- AAD = `github_oauth|{telegram_user_id}|tokens`.
CREATE TABLE user_github_oauth_connections (
  telegram_user_id INTEGER PRIMARY KEY,
  github_login TEXT NOT NULL CHECK (github_login = lower(github_login)),
  tokens BLOB NOT NULL,
  key_version INTEGER NOT NULL,
  expires_at INTEGER,
  version TEXT NOT NULL DEFAULT '',
  refresh_lease_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- Short-lived GitHub OAuth states and confirmation codes.
-- AAD = `github_oauth_state|{telegram_user_id}|secret`.
CREATE TABLE user_github_oauth_states (
  telegram_user_id INTEGER PRIMARY KEY,
  state_hash TEXT UNIQUE,
  code_hash TEXT,
  secret BLOB,
  key_version INTEGER,
  expires_at INTEGER NOT NULL
);

-- On-demand PR triage verdicts bound to (team_id, repo, pr_number, head_sha, telegram_user_id).
CREATE TABLE pr_triage_verdicts (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id),
  repo TEXT NOT NULL CHECK (repo = lower(repo)),
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  telegram_user_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'submitting', 'voided', 'submitted', 'expired')),
  verdict TEXT NOT NULL CHECK (verdict IN ('approve', 'request_changes', 'review_locally')),
  summary TEXT NOT NULL DEFAULT '',
  drafted_comment TEXT NOT NULL DEFAULT '',
  pending_edit INTEGER NOT NULL DEFAULT 0 CHECK (pending_edit IN (0, 1)),
  dm_message_id INTEGER,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_pr_triage_verdicts_pr_active
  ON pr_triage_verdicts (team_id, repo, pr_number, status);

CREATE INDEX idx_pr_triage_verdicts_user_pending
  ON pr_triage_verdicts (telegram_user_id, pending_edit, status);
