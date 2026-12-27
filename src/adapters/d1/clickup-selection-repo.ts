import type { FollowedEntry, TrackerSelectionRepo } from "../../domain/ports";

interface Row {
  kind: FollowedEntry["kind"];
  target_id: string;
  name: string;
  parent_id: string | null;
  folder_name: string | null;
}

export function createD1TrackerSelectionRepo(db: D1Database): TrackerSelectionRepo {
  return {
    async get(teamId, workspaceId) {
      const { results } = await db
        .prepare(
          `SELECT kind, target_id, name, parent_id, folder_name FROM clickup_follows
           WHERE team_id = ? AND workspace_id = ? ORDER BY rowid`,
        )
        .bind(teamId, workspaceId)
        .all<Row>();
      return results.map((row) => ({
        kind: row.kind,
        id: row.target_id,
        name: row.name,
        parentId: row.parent_id,
        folderName: row.folder_name,
      }));
    },

    async set(teamId, workspaceId, entry, on) {
      const key = [teamId, workspaceId, entry.kind, entry.id];
      const statement = on
        ? db
            .prepare(
              `INSERT OR REPLACE INTO clickup_follows (team_id, workspace_id, kind, target_id, name, parent_id, folder_name)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(...key, entry.name ?? entry.id, entry.parentId ?? null, entry.folderName ?? null)
        : db
            .prepare("DELETE FROM clickup_follows WHERE team_id = ? AND workspace_id = ? AND kind = ? AND target_id = ?")
            .bind(...key);
      await statement.run();
    },
  };
}
