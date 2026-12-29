-- Per-member PR review notifications and stale reminders (Phase 2).
-- Lowercase repo and reviewer_login, epoch-ms integer timestamps.

CREATE TABLE github_review_notifications (
  team_id TEXT NOT NULL REFERENCES teams(id),
  repo TEXT NOT NULL CHECK (repo = lower(repo)),
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL DEFAULT '',
  reviewer_login TEXT NOT NULL CHECK (reviewer_login = lower(reviewer_login)),
  pr_title TEXT NOT NULL DEFAULT '',
  pr_url TEXT NOT NULL DEFAULT '',
  is_draft INTEGER NOT NULL DEFAULT 0 CHECK (is_draft IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('pending', 'resolved', 'closed')),
  requested_at INTEGER NOT NULL,
  last_notified_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, repo, pr_number, reviewer_login)
);

CREATE INDEX idx_github_review_notifications_stale
  ON github_review_notifications (state, is_draft, requested_at, last_notified_at);

CREATE INDEX idx_github_review_notifications_pr
  ON github_review_notifications (team_id, repo, pr_number);
