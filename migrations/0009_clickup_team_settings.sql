-- ClickUp team settings (issues #59, #60). Additive only: the previously
-- deployed Worker never reads this table.
CREATE TABLE clickup_team_settings (
  team_id TEXT PRIMARY KEY REFERENCES teams(id),
  workspace_id TEXT NOT NULL,
  list_id TEXT,
  list_name TEXT,
  updated_at INTEGER NOT NULL
);
