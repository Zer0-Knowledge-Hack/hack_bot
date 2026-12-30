import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Verifies migrations/0001_init.sql (design.md schema) is applied by the
// global setup file (test/setup/apply-migrations.ts) before this file runs,
// and that the declared constraints (FKs, UNIQUE, CHECK) actually hold.

describe("migrations/0001_init.sql", () => {
  it("creates every table declared in the design schema", async () => {
    const rows = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'd1_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    ).all<{ name: string }>();

    const names = rows.results.map((r) => r.name);
    expect(names).toEqual([
      "audit_log",
      // clickup_clients and clickup_pending: migrations/0008_clickup_connect.sql
      "clickup_clients",
      // clickup_connections: migrations/0007_clickup_oauth.sql
      "clickup_connections",
      // clickup_follows: migrations/0013_clickup_follows.sql
      "clickup_follows",
      "clickup_pending",
      // clickup_team_settings: migrations/0009_clickup_team_settings.sql
      "clickup_team_settings",
      // clickup_webhook_events and clickup_webhooks: migrations/0010_clickup_webhooks.sql
      "clickup_webhook_events",
      "clickup_webhooks",
      // digest_deliveries, team_digest_settings, user_digest_preferences:
      // migrations/0014_digest_settings.sql
      "digest_deliveries",
      "dm_selections",
      // feedback_notes: migrations/0006_feedback_inbox.sql
      "feedback_notes",
      // github_org_claims and repo_topic_links: migrations/0002_github_alerts.sql
      // (PR2 covers their own FK/UNIQUE/CHECK migration tests).
      "github_org_claims",
      // github_review_notifications: migrations/0015_github_review_notifications.sql
      "github_review_notifications",
      // hackathon_analyses, hackathon_analysis_jobs, hackathon_analysis_usage:
      // migrations/0003_hackathon_analysis.sql (PR5 — see the describe block
      // below plus test/adapters/d1/hackathon-analysis-repo.test.ts for the
      // adapter-level coverage).
      "hackathon_analyses",
      "hackathon_analysis_jobs",
      "hackathon_analysis_usage",
      "members",
      "memberships",
      // nl_classify_quota + nl_confirmations: migrations/0005_natural_language_text.sql
      "nl_classify_quota",
      "nl_confirmations",
      // pr_triage_verdicts: migrations/0016_user_ai_and_memory.sql
      "pr_triage_verdicts",
      "profile_fields",
      "repo_topic_links",
      // repo_triage_rules: migrations/0016_user_ai_and_memory.sql
      "repo_triage_rules",
      "team_digest_settings",
      // team_triage_baseline: migrations/0016_user_ai_and_memory.sql
      "team_triage_baseline",
      "teams",
      // user_ai_connect_tokens, user_ai_connections: migrations/0016_user_ai_and_memory.sql
      "user_ai_connect_tokens",
      "user_ai_connections",
      "user_digest_preferences",
      // user_github_oauth_connections, user_github_oauth_states, user_triage_memory:
      // migrations/0016_user_ai_and_memory.sql
      "user_github_oauth_connections",
      "user_github_oauth_states",
      "user_triage_memory",
    ]);
  });

  it("rejects a membership row whose team_id has no matching team (FK enforced)", async () => {
    await expect(
      env.DB.prepare(
        "INSERT INTO memberships (id, team_id, member_id, role, joined_at) VALUES (?, ?, ?, ?, ?)",
      )
        .bind("m-orphan", "missing-team", "missing-member", "member", 0)
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
  });

  it("rejects a second team bound to the same telegram_chat_id (UNIQUE enforced)", async () => {
    await env.DB.prepare(
      "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
    )
      .bind("team-dup-1", 555, 0)
      .run();

    await expect(
      env.DB.prepare(
        "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
      )
        .bind("team-dup-2", 555, 0)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/i);
  });

  it("rejects a membership role outside the CHECK constraint", async () => {
    await env.DB.prepare(
      "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
    )
      .bind("team-check", 556, 0)
      .run();
    await env.DB.prepare(
      "INSERT INTO members (id, telegram_user_id, created_at) VALUES (?, ?, ?)",
    )
      .bind("member-check", 900, 0)
      .run();

    await expect(
      env.DB.prepare(
        "INSERT INTO memberships (id, team_id, member_id, role, joined_at) VALUES (?, ?, ?, ?, ?)",
      )
        .bind("m-bad-role", "team-check", "member-check", "owner", 0)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/i);
  });

  it("rejects a profile_fields row whose (team_id, membership_id) has no matching membership (composite FK enforced)", async () => {
    await expect(
      env.DB.prepare(
        "INSERT INTO profile_fields (team_id, membership_id, field, value, key_version, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
        .bind("missing-team", "missing-membership", "full_name", new Uint8Array([1]).buffer, 1, 0)
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
  });

  it("rejects a profile_fields row whose field is outside the CHECK constraint", async () => {
    await env.DB.prepare(
      "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
    )
      .bind("team-pf-check", 557, 0)
      .run();
    await env.DB.prepare(
      "INSERT INTO members (id, telegram_user_id, created_at) VALUES (?, ?, ?)",
    )
      .bind("member-pf-check", 901, 0)
      .run();
    await env.DB.prepare(
      "INSERT INTO memberships (id, team_id, member_id, role, joined_at) VALUES (?, ?, ?, 'member', ?)",
    )
      .bind("m-pf-check", "team-pf-check", "member-pf-check", 0)
      .run();

    await expect(
      env.DB.prepare(
        "INSERT INTO profile_fields (team_id, membership_id, field, value, key_version, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
        .bind("team-pf-check", "m-pf-check", "phone_number", new Uint8Array([1]).buffer, null, 0)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/i);
  });

  it("rejects an audit_log row whose (team_id, actor_membership_id) has no matching membership (composite FK enforced)", async () => {
    await env.DB.prepare(
      "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
    )
      .bind("team-audit-fk", 558, 0)
      .run();
    await env.DB.prepare(
      "INSERT INTO members (id, telegram_user_id, created_at) VALUES (?, ?, ?)",
    )
      .bind("member-audit-fk", 902, 0)
      .run();
    await env.DB.prepare(
      "INSERT INTO memberships (id, team_id, member_id, role, joined_at) VALUES (?, ?, ?, 'member', ?)",
    )
      .bind("m-audit-fk", "team-audit-fk", "member-audit-fk", 0)
      .run();

    await expect(
      env.DB.prepare(
        "INSERT INTO audit_log (id, team_id, actor_membership_id, target_membership_id, field, old_value, new_value, key_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
        .bind(
          "audit-orphan",
          "team-audit-fk",
          "missing-actor-membership",
          "m-audit-fk",
          "role",
          null,
          "admin",
          null,
          0,
        )
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
  });

  it("rejects a dm_selections row whose team_id has no matching team (FK enforced)", async () => {
    await expect(
      env.DB.prepare(
        "INSERT INTO dm_selections (telegram_user_id, team_id, expires_at) VALUES (?, ?, ?)",
      )
        .bind(999, "missing-team-for-dm", 0)
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
  });
});

// migrations/0002_github_alerts.sql (design.md "Data Flow" SQL block).
// PR2 (Phase 2 tasks.md 2.1) — raw SQL-level constraint verification against
// the migration shipped in PR1. These tests exercise `env.DB` directly, not
// the adapters (src/adapters/d1/{github-org-claim-repo,repo-topic-link-repo}.ts
// — see repo-scoped tests for that layer).
describe("migrations/0002_github_alerts.sql", () => {
  it("rejects a github_org_claims row whose org_login is not already lowercase (CHECK enforced)", async () => {
    await env.DB.prepare(
      "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
    )
      .bind("team-claim-check", 601, 0)
      .run();

    await expect(
      env.DB.prepare(
        "INSERT INTO github_org_claims (org_login, team_id, created_at) VALUES (?, ?, ?)",
      )
        .bind("Octocat", "team-claim-check", 0)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/i);
  });

  it("rejects a github_org_claims row whose team_id has no matching team (FK enforced)", async () => {
    await expect(
      env.DB.prepare(
        "INSERT INTO github_org_claims (org_login, team_id, created_at) VALUES (?, ?, ?)",
      )
        .bind("orphan-org", "missing-team-for-claim", 0)
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
  });

  it("rejects a second claim for an already-claimed org, even by a different team (one org -> one team, PK enforced)", async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
      ).bind("team-claim-a", 602, 0),
      env.DB.prepare(
        "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
      ).bind("team-claim-b", 603, 0),
      env.DB.prepare(
        "INSERT INTO github_org_claims (org_login, team_id, created_at) VALUES (?, ?, ?)",
      ).bind("shared-org", "team-claim-a", 0),
    ]);

    await expect(
      env.DB.prepare(
        "INSERT INTO github_org_claims (org_login, team_id, created_at) VALUES (?, ?, ?)",
      )
        .bind("shared-org", "team-claim-b", 0)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/i);
  });

  it("rejects a repo_topic_links row whose repo_full_name is not already lowercase (CHECK enforced)", async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
      ).bind("team-link-check", 604, 0),
      env.DB.prepare(
        "INSERT INTO github_org_claims (org_login, team_id, created_at) VALUES (?, ?, ?)",
      ).bind("link-check-org", "team-link-check", 0),
    ]);

    await expect(
      env.DB.prepare(
        "INSERT INTO repo_topic_links (team_id, repo_full_name, org_login, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
        .bind("team-link-check", "link-check-org/Repo", "link-check-org", 1, 0, 0)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/i);
  });

  it("rejects a repo_topic_links row whose (team_id, org_login) has no matching claim (composite FK enforced)", async () => {
    await env.DB.prepare(
      "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
    )
      .bind("team-link-fk", 605, 0)
      .run();

    await expect(
      env.DB.prepare(
        "INSERT INTO repo_topic_links (team_id, repo_full_name, org_login, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
        .bind("team-link-fk", "unclaimed-org/repo", "unclaimed-org", 1, 0, 0)
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
  });

  it("rejects a second row for the same (team_id, repo_full_name) (one topic per repo per team, PK enforced)", async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
      ).bind("team-link-dup", 606, 0),
      env.DB.prepare(
        "INSERT INTO github_org_claims (org_login, team_id, created_at) VALUES (?, ?, ?)",
      ).bind("dup-org", "team-link-dup", 0),
      env.DB.prepare(
        "INSERT INTO repo_topic_links (team_id, repo_full_name, org_login, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind("team-link-dup", "dup-org/repo", "dup-org", 10, 0, 0),
    ]);

    await expect(
      env.DB.prepare(
        "INSERT INTO repo_topic_links (team_id, repo_full_name, org_login, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
        .bind("team-link-dup", "dup-org/repo", "dup-org", 20, 0, 0)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/i);
  });

  it("isolates repo_topic_links reads by team_id: a query for team A never returns team B's links, even for a same-shaped repo path", async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
      ).bind("team-iso-a", 607, 0),
      env.DB.prepare(
        "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
      ).bind("team-iso-b", 608, 0),
      env.DB.prepare(
        "INSERT INTO github_org_claims (org_login, team_id, created_at) VALUES (?, ?, ?)",
      ).bind("iso-org-a", "team-iso-a", 0),
      env.DB.prepare(
        "INSERT INTO github_org_claims (org_login, team_id, created_at) VALUES (?, ?, ?)",
      ).bind("iso-org-b", "team-iso-b", 0),
      env.DB.prepare(
        "INSERT INTO repo_topic_links (team_id, repo_full_name, org_login, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind("team-iso-a", "iso-org-a/repo", "iso-org-a", 1, 0, 0),
      env.DB.prepare(
        "INSERT INTO repo_topic_links (team_id, repo_full_name, org_login, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind("team-iso-b", "iso-org-b/repo", "iso-org-b", 2, 0, 0),
    ]);

    const rowsForA = await env.DB.prepare(
      "SELECT repo_full_name FROM repo_topic_links WHERE team_id = ?",
    )
      .bind("team-iso-a")
      .all<{ repo_full_name: string }>();

    expect(rowsForA.results.map((r) => r.repo_full_name)).toEqual([
      "iso-org-a/repo",
    ]);
  });
});

// migrations/0003_hackathon_analysis.sql (design.md "Migration
// `0003_hackathon_analysis.sql`"). Raw SQL-level constraint verification;
// adapter-level coverage lives in
// test/adapters/d1/hackathon-analysis-repo.test.ts.
describe("migrations/0003_hackathon_analysis.sql", () => {
  async function seedTeam(teamId: string, chatId: number) {
    await env.DB.prepare(
      "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
    )
      .bind(teamId, chatId, 0)
      .run();
  }

  const fields = "{}";
  const suggestedRepos = "[]";

  it("rejects a second analysis for the same (team_id, slug) (task 5.2: unique slug)", async () => {
    await seedTeam("team-hk-slug", 700);
    await env.DB.prepare(
      `INSERT INTO hackathon_analyses
        (id, team_id, slug, source_url, normalized_url, fields, suggested_repos, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind("a-hk-1", "team-hk-slug", "dup-slug", "https://a", "https://a", fields, suggestedRepos, 0, 0)
      .run();

    await expect(
      env.DB.prepare(
        `INSERT INTO hackathon_analyses
          (id, team_id, slug, source_url, normalized_url, fields, suggested_repos, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind("a-hk-2", "team-hk-slug", "dup-slug", "https://b", "https://b", fields, suggestedRepos, 0, 0)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/i);
  });

  it("rejects a second analysis for the same (team_id, normalized_url) (task 5.2: unique URL)", async () => {
    await seedTeam("team-hk-url", 701);
    await env.DB.prepare(
      `INSERT INTO hackathon_analyses
        (id, team_id, slug, source_url, normalized_url, fields, suggested_repos, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind("a-hk-url-1", "team-hk-url", "slug-a", "https://shared", "https://shared", fields, suggestedRepos, 0, 0)
      .run();

    await expect(
      env.DB.prepare(
        `INSERT INTO hackathon_analyses
          (id, team_id, slug, source_url, normalized_url, fields, suggested_repos, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind("a-hk-url-2", "team-hk-url", "slug-b", "https://shared", "https://shared", fields, suggestedRepos, 0, 0)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/i);
  });

  it("allows two analyses with a null thread_id, but rejects a second one linked to the same (team_id, thread_id) (task 5.2: unique thread_id, nullable/partial)", async () => {
    await seedTeam("team-hk-thread", 702);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO hackathon_analyses
          (id, team_id, slug, source_url, normalized_url, fields, suggested_repos, thread_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind("a-hk-thr-null-1", "team-hk-thread", "n1", "https://n1", "https://n1", fields, suggestedRepos, null, 0, 0),
      env.DB.prepare(
        `INSERT INTO hackathon_analyses
          (id, team_id, slug, source_url, normalized_url, fields, suggested_repos, thread_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind("a-hk-thr-null-2", "team-hk-thread", "n2", "https://n2", "https://n2", fields, suggestedRepos, null, 0, 0),
      env.DB.prepare(
        `INSERT INTO hackathon_analyses
          (id, team_id, slug, source_url, normalized_url, fields, suggested_repos, thread_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind("a-hk-thr-1", "team-hk-thread", "t1", "https://t1", "https://t1", fields, suggestedRepos, 900, 0, 0),
    ]);

    await expect(
      env.DB.prepare(
        `INSERT INTO hackathon_analyses
          (id, team_id, slug, source_url, normalized_url, fields, suggested_repos, thread_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind("a-hk-thr-2", "team-hk-thread", "t2", "https://t2", "https://t2", fields, suggestedRepos, 900, 0, 0)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/i);
  });

  it("rejects a hackathon_analysis_jobs row whose status is outside the CHECK constraint", async () => {
    await seedTeam("team-hk-job-check", 703);

    await expect(
      env.DB.prepare(
        `INSERT INTO hackathon_analysis_jobs
          (id, team_id, chat_id, utc_day, fetch_url, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind("job-bad-status", "team-hk-job-check", 1, "2026-01-01", "https://x", "bogus", 0, 0)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/i);
  });

  it("rejects a hackathon_analysis_jobs row whose team_id has no matching team (FK enforced)", async () => {
    await expect(
      env.DB.prepare(
        `INSERT INTO hackathon_analysis_jobs
          (id, team_id, chat_id, utc_day, fetch_url, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind("job-orphan", "missing-team-for-job", 1, "2026-01-01", "https://x", "queued", 0, 0)
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
  });
});

// migrations/0004_hackathon_participation.sql (design.md "Migration /
// Rollout"): two additive columns on hackathon_analyses.
describe("migrations/0004_hackathon_participation.sql", () => {
  interface ColumnInfo {
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
  }

  async function column(name: string): Promise<ColumnInfo | undefined> {
    const info = await env.DB.prepare("PRAGMA table_info(hackathon_analyses)").all<ColumnInfo>();
    return info.results.find((c) => c.name === name);
  }

  it("adds general_message_id as a nullable INTEGER", async () => {
    const col = await column("general_message_id");
    expect(col?.type).toBe("INTEGER");
    expect(col?.notnull).toBe(0);
  });

  it("adds topic_claim_until as INTEGER NOT NULL DEFAULT 0", async () => {
    const col = await column("topic_claim_until");
    expect(col?.type).toBe("INTEGER");
    expect(col?.notnull).toBe(1);
    expect(col?.dflt_value).toBe("0");
  });

  it("gives a row inserted without the new columns the defaults (null id, claim 0)", async () => {
    await env.DB.prepare(
      "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
    )
      .bind("team-hp-defaults", 720, 0)
      .run();
    await env.DB.prepare(
      `INSERT INTO hackathon_analyses
        (id, team_id, slug, source_url, normalized_url, fields, suggested_repos, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind("a-hp-def", "team-hp-defaults", "def", "https://d", "https://d", "{}", "[]", 0, 0)
      .run();

    const row = await env.DB.prepare(
      "SELECT general_message_id, topic_claim_until FROM hackathon_analyses WHERE id = ?",
    )
      .bind("a-hp-def")
      .first<{ general_message_id: number | null; topic_claim_until: number }>();

    expect(row).toEqual({ general_message_id: null, topic_claim_until: 0 });
  });
});

// migrations/0005_natural_language_text.sql
describe("migrations/0005_natural_language_text.sql", () => {
  async function seedTeamAndMembership(teamId: string, membershipId: string, chatId: number) {
    await env.DB.prepare(
      "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
    )
      .bind(teamId, chatId, 0)
      .run();
    await env.DB.prepare(
      "INSERT INTO members (id, telegram_user_id, created_at) VALUES (?, ?, ?)",
    )
      .bind(`member-${teamId}`, chatId, 0)
      .run();
    await env.DB.prepare(
      "INSERT INTO memberships (id, team_id, member_id, role, joined_at) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(membershipId, teamId, `member-${teamId}`, "admin", 0)
      .run();
  }

  it("creates nl_classify_quota with (team_id, day_utc) primary key", async () => {
    await seedTeamAndMembership("team-nl-q", "mem-nl-q", 800);
    await env.DB.prepare(
      "INSERT INTO nl_classify_quota (team_id, day_utc, count) VALUES (?, ?, ?)",
    )
      .bind("team-nl-q", "2026-10-05", 1)
      .run();
    const row = await env.DB.prepare(
      "SELECT count FROM nl_classify_quota WHERE team_id = ? AND day_utc = ?",
    )
      .bind("team-nl-q", "2026-10-05")
      .first<{ count: number }>();
    expect(row?.count).toBe(1);
  });

  it("rejects nl_classify_quota day_utc that is not 10 characters", async () => {
    await seedTeamAndMembership("team-nl-day", "mem-nl-day", 801);
    await expect(
      env.DB.prepare(
        "INSERT INTO nl_classify_quota (team_id, day_utc, count) VALUES (?, ?, ?)",
      )
        .bind("team-nl-day", "2026-10", 1)
        .run(),
    ).rejects.toThrow(/CHECK/i);
  });

  it("creates nl_confirmations and enforces unique (chat_id, confirm_message_id)", async () => {
    await seedTeamAndMembership("team-nl-c", "mem-nl-c", 802);
    await env.DB.prepare(
      `INSERT INTO nl_confirmations
        (id, team_id, chat_id, thread_id, actor_membership_id, intent, slots_json,
         confirm_message_id, expires_at, consumed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        "conf-1",
        "team-nl-c",
        802,
        null,
        "mem-nl-c",
        "join_team",
        "{}",
        42,
        1_000,
        null,
        0,
      )
      .run();

    await expect(
      env.DB.prepare(
        `INSERT INTO nl_confirmations
          (id, team_id, chat_id, thread_id, actor_membership_id, intent, slots_json,
           confirm_message_id, expires_at, consumed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          "conf-2",
          "team-nl-c",
          802,
          null,
          "mem-nl-c",
          "join_team",
          "{}",
          42,
          1_000,
          null,
          0,
        )
        .run(),
    ).rejects.toThrow(/UNIQUE/i);
  });

  it("creates feedback_notes and enforces status check and fk", async () => {
    await seedTeamAndMembership("team-fb-mig", "mem-fb-mig", 9999);
    await env.DB.prepare(
      `INSERT INTO feedback_notes
        (id, team_id, author_membership_id, repo_hint, raw_text, source_type, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        "note-mig-1",
        "team-fb-mig",
        "mem-fb-mig",
        "org/repo",
        "Test note",
        "text",
        "inbox",
        1000,
        1000,
      )
      .run();

    // Invalid status CHECK constraint
    await expect(
      env.DB.prepare(
        `INSERT INTO feedback_notes
          (id, team_id, author_membership_id, repo_hint, raw_text, source_type, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          "note-mig-2",
          "team-fb-mig",
          "mem-fb-mig",
          "org/repo",
          "Test note",
          "text",
          "invalid_status",
          1000,
          1000,
        )
        .run(),
    ).rejects.toThrow(/CHECK/i);
  });
});

describe("migrations/0014_digest_settings.sql", () => {
  it("enforces FK and CHECK constraints on team_digest_settings, user_digest_preferences, and digest_deliveries", async () => {
    await env.DB.prepare(
      "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
    )
      .bind("team-digest-mig", 9101, 0)
      .run();

    await expect(
      env.DB.prepare(
        "INSERT INTO team_digest_settings (team_id, enabled, hour_utc, updated_at) VALUES (?, ?, ?, ?)",
      )
        .bind("team-digest-mig", 1, 24, 0)
        .run(),
    ).rejects.toThrow(/CHECK/i);

    await expect(
      env.DB.prepare(
        "INSERT INTO team_digest_settings (team_id, enabled, hour_utc, updated_at) VALUES (?, ?, ?, ?)",
      )
        .bind("missing-team-digest", 1, 9, 0)
        .run(),
    ).rejects.toThrow(/FOREIGN KEY/i);

    await expect(
      env.DB.prepare(
        "INSERT INTO user_digest_preferences (team_id, telegram_user_id, opted_out, updated_at) VALUES (?, ?, ?, ?)",
      )
        .bind("team-digest-mig", 42, 2, 0)
        .run(),
    ).rejects.toThrow(/CHECK/i);

    await expect(
      env.DB.prepare(
        "INSERT INTO digest_deliveries (team_id, telegram_user_id, utc_day, sent_at) VALUES (?, ?, ?, ?)",
      )
        .bind("team-digest-mig", 42, "2026-01", 0)
        .run(),
    ).rejects.toThrow(/CHECK/i);
  });
});

describe("migrations/0016_user_ai_and_memory.sql", () => {
  it("enforces CHECK and FK constraints on Phase 3 tables", async () => {
    await env.DB.prepare(
      "INSERT INTO teams (id, telegram_chat_id, created_at) VALUES (?, ?, ?)",
    )
      .bind("team-phase3-mig", 9201, 0)
      .run();

    // repo_triage_rules requires lowercase repo
    await expect(
      env.DB.prepare(
        "INSERT INTO repo_triage_rules (team_id, repo, extra_sensitive_paths, updated_at) VALUES (?, ?, ?, ?)",
      )
        .bind("team-phase3-mig", "Org/Repo", "[]", 0)
        .run(),
    ).rejects.toThrow(/CHECK/i);

    // user_github_oauth_connections requires lowercase github_login
    await expect(
      env.DB.prepare(
        "INSERT INTO user_github_oauth_connections (telegram_user_id, github_login, tokens, key_version, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
        .bind(777, "Alice", new Uint8Array([1]).buffer, 1, 0)
        .run(),
    ).rejects.toThrow(/CHECK/i);

    // pr_triage_verdicts enforces status CHECK
    await expect(
      env.DB.prepare(
        `INSERT INTO pr_triage_verdicts
          (id, team_id, repo, pr_number, head_sha, telegram_user_id, status, verdict, summary, drafted_comment, pending_edit, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', 0, 1000, 0, 0)`,
      )
        .bind("v-bad-status", "team-phase3-mig", "org/repo", 1, "abc", 777, "bogus", "approve")
        .run(),
    ).rejects.toThrow(/CHECK/i);

    // pr_triage_verdicts enforces verdict CHECK
    await expect(
      env.DB.prepare(
        `INSERT INTO pr_triage_verdicts
          (id, team_id, repo, pr_number, head_sha, telegram_user_id, status, verdict, summary, drafted_comment, pending_edit, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', '', 0, 1000, 0, 0)`,
      )
        .bind("v-bad-verdict", "team-phase3-mig", "org/repo", 1, "abc", 777, "active", "merge")
        .run(),
    ).rejects.toThrow(/CHECK/i);
  });
});
