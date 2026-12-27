-- The ClickUp user behind each login, learned the first time a notice needs to
-- mention someone; a new login clears it. Additive only: the previously
-- deployed Worker never reads this column.
ALTER TABLE clickup_connections ADD COLUMN clickup_user_id INTEGER;
-- When reading that id last failed, so a broken login is not asked every time.
ALTER TABLE clickup_connections ADD COLUMN clickup_lookup_failed_at INTEGER;
