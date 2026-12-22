import type { TeamId } from "../../domain/ids";
import type { TrackerSettingsRepo } from "../../domain/ports";

interface SettingsRow {
  workspace_id: string;
  list_id: string | null;
  list_name: string | null;
}

export function createD1TrackerSettingsRepo(db: D1Database): TrackerSettingsRepo {
  return {
    async get(teamId: TeamId) {
      const row = await db
        .prepare("SELECT workspace_id, list_id, list_name FROM clickup_team_settings WHERE team_id = ?")
        .bind(teamId)
        .first<SettingsRow>();
      return row ? { workspaceId: row.workspace_id, listId: row.list_id, listName: row.list_name } : null;
    },

    async setWorkspace(teamId, workspaceId, now) {
      // A list of another workspace is meaningless, so it is cleared.
      await db
        .prepare(
          `INSERT INTO clickup_team_settings (team_id, workspace_id, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT (team_id) DO UPDATE SET
             list_id = CASE WHEN workspace_id = excluded.workspace_id THEN list_id END,
             list_name = CASE WHEN workspace_id = excluded.workspace_id THEN list_name END,
             workspace_id = excluded.workspace_id,
             updated_at = excluded.updated_at`,
        )
        .bind(teamId, workspaceId, now)
        .run();
    },

    async setDefaultList(teamId, workspaceId, list, now) {
      await db
        .prepare(
          `INSERT INTO clickup_team_settings (team_id, workspace_id, list_id, list_name, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (team_id) DO UPDATE SET
             workspace_id = excluded.workspace_id,
             list_id = excluded.list_id,
             list_name = excluded.list_name,
             updated_at = excluded.updated_at`,
        )
        .bind(teamId, workspaceId, list.id, list.name, now)
        .run();
    },
  };
}
