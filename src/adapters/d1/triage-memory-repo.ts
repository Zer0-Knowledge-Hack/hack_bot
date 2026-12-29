// D1 storage for explicit per-user triage memory/skills, team baseline
// criteria, and per-repo extra sensitive pre-filter paths (Phase 3).

import type {
  RepoTriageRules,
  TeamTriageBaseline,
  UserTriageMemory,
} from "../../domain/entities";
import type { RepoFullName } from "../../domain/github";
import type { TeamId } from "../../domain/ids";
import type { TriageMemoryRepo } from "../../domain/ports";
import {
  assertTeamBaselineWithinLimit,
  assertUserMemoryWithinLimit,
  normalizeExtraSensitivePaths,
} from "../../domain/triage/memory";

interface UserMemoryRow {
  telegram_user_id: number;
  preferences: string;
  criteria: string;
  skill_md: string;
  updated_at: number;
}

interface TeamBaselineRow {
  team_id: string;
  criteria: string;
  updated_at: number;
}

interface RepoRulesRow {
  team_id: string;
  repo: string;
  extra_sensitive_paths: string;
  updated_at: number;
}

function parsePathsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

export function createD1TriageMemoryRepo(db: D1Database): TriageMemoryRepo {
  return {
    async getUserMemory(telegramUserId: number): Promise<UserTriageMemory | null> {
      const row = await db
        .prepare(
          "SELECT telegram_user_id, preferences, criteria, skill_md, updated_at FROM user_triage_memory WHERE telegram_user_id = ?",
        )
        .bind(telegramUserId)
        .first<UserMemoryRow>();
      if (!row) return null;
      return {
        telegramUserId: row.telegram_user_id,
        preferences: row.preferences,
        criteria: row.criteria,
        skillMd: row.skill_md,
        updatedAt: row.updated_at,
      };
    },

    async saveUserMemory(
      telegramUserId: number,
      memory: { preferences: string; criteria: string; skillMd: string },
      now: number,
    ): Promise<void> {
      assertUserMemoryWithinLimit(memory);
      await db
        .prepare(
          `INSERT INTO user_triage_memory
             (telegram_user_id, preferences, criteria, skill_md, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(telegram_user_id) DO UPDATE SET
             preferences = excluded.preferences,
             criteria = excluded.criteria,
             skill_md = excluded.skill_md,
             updated_at = excluded.updated_at`,
        )
        .bind(
          telegramUserId,
          memory.preferences,
          memory.criteria,
          memory.skillMd,
          now,
        )
        .run();
    },

    async clearUserMemory(telegramUserId: number): Promise<void> {
      await db
        .prepare("DELETE FROM user_triage_memory WHERE telegram_user_id = ?")
        .bind(telegramUserId)
        .run();
    },

    async getTeamBaseline(teamId: TeamId): Promise<TeamTriageBaseline | null> {
      const row = await db
        .prepare(
          "SELECT team_id, criteria, updated_at FROM team_triage_baseline WHERE team_id = ?",
        )
        .bind(teamId)
        .first<TeamBaselineRow>();
      if (!row) return null;
      return {
        teamId: row.team_id as TeamId,
        criteria: row.criteria,
        updatedAt: row.updated_at,
      };
    },

    async saveTeamBaseline(
      teamId: TeamId,
      criteria: string,
      now: number,
    ): Promise<void> {
      assertTeamBaselineWithinLimit(criteria);
      await db
        .prepare(
          `INSERT INTO team_triage_baseline (team_id, criteria, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(team_id) DO UPDATE SET
             criteria = excluded.criteria,
             updated_at = excluded.updated_at`,
        )
        .bind(teamId, criteria, now)
        .run();
    },

    async getRepoRules(
      teamId: TeamId,
      repo: RepoFullName,
    ): Promise<RepoTriageRules | null> {
      const normalizedRepo = repo.toLowerCase() as RepoFullName;
      const row = await db
        .prepare(
          "SELECT team_id, repo, extra_sensitive_paths, updated_at FROM repo_triage_rules WHERE team_id = ? AND repo = ?",
        )
        .bind(teamId, normalizedRepo)
        .first<RepoRulesRow>();
      if (!row) return null;
      return {
        teamId: row.team_id as TeamId,
        repo: row.repo as RepoFullName,
        extraSensitivePaths: parsePathsJson(row.extra_sensitive_paths),
        updatedAt: row.updated_at,
      };
    },

    async saveRepoRules(
      teamId: TeamId,
      repo: RepoFullName,
      extraSensitivePaths: readonly string[],
      now: number,
    ): Promise<void> {
      const normalizedRepo = repo.toLowerCase() as RepoFullName;
      const cleaned = normalizeExtraSensitivePaths(extraSensitivePaths);
      await db
        .prepare(
          `INSERT INTO repo_triage_rules (team_id, repo, extra_sensitive_paths, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(team_id, repo) DO UPDATE SET
             extra_sensitive_paths = excluded.extra_sensitive_paths,
             updated_at = excluded.updated_at`,
        )
        .bind(teamId, normalizedRepo, JSON.stringify(cleaned), now)
        .run();
    },
  };
}
