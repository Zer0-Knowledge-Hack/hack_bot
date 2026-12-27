-- When reading a login's ClickUp user id last failed, so a broken login is not
-- asked every time. Additive only.
ALTER TABLE clickup_connections ADD COLUMN clickup_lookup_failed_at INTEGER;
