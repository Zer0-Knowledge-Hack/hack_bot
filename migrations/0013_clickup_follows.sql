-- What each team follows in ClickUp (issue #83). Additive only: the previously
-- deployed Worker never reads this table.
CREATE TABLE clickup_follows (
  team_id TEXT NOT NULL REFERENCES teams(id),
  workspace_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('folder', 'list', 'excluded', 'event')),
  target_id TEXT NOT NULL,
  name TEXT NOT NULL,
  -- The space of a folder, or the folder of an excluded list.
  parent_id TEXT,
  -- The folder of a followed list, for its notices.
  folder_name TEXT,
  PRIMARY KEY (team_id, workspace_id, kind, target_id)
);
