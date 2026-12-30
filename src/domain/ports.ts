import type { TextSpan } from "./clickup";
import type {
  AnalysisJobMessage,
  AuditDraft,
  ClaimResult,
  HackathonAnalysis,
  Member,
  Membership,
  NewAnalysisJob,
  ProfileField,
  DmSelection,
  RepoTopicLink,
  Team,
  FeedbackNote,
  FeedbackStatus,
  PendingReviewNotification,
  PrTriageJobMessage,
  PrTriageMetadata,
  PrTriageVerdict,
  RepoTriageRules,
  TeamTriageBaseline,
  UserTriageMemory,
} from "./entities";
import type { RepoFullName } from "./github";
import type { MemberId, MembershipId, TeamId } from "./ids";
import type { Role } from "./entities";
import type { ExtractionAttemptDiagnostics, LlmParseFailureCode } from "./errors";
import type { IntentClassifierInput, IntentResult, NlSlots } from "./nl/intents";
import type { NlConfirmation } from "./nl/confirmation";

// Every tenant-scoped method takes TeamId as its first parameter. This is a
// deliberate design constraint (see design.md "Tenancy") that makes
// cross-tenant leaks a type-checkable mistake, not just a review nit.

export interface TeamRepo {
  findByChatId(chatId: number): Promise<Team | null>;
  get(teamId: TeamId): Promise<Team | null>;
  create(team: Team): Promise<void>;
  // Persists the bound thread id and its audit row atomically (design.md
  // "Atomicity" — same one-batch-write contract as MembershipRepo/ProfileRepo
  // write methods). `actorMembershipId` is required because audit_log.actor_
  // membership_id is a NOT NULL FK (schema) that AuditDraft alone cannot
  // supply — the caller (use case) knows who performed the action.
  bindDataChannel(
    teamId: TeamId,
    threadId: number,
    actorMembershipId: MembershipId,
    audit: AuditDraft,
  ): Promise<void>;
}

export interface MemberRepo {
  findByTelegramUserId(telegramUserId: number): Promise<Member | null>;
  // Idempotent on `telegramUserId` (UNIQUE). MUST return the ACTUALLY
  // persisted member — not the caller-supplied `member` — because a
  // concurrent writer may have already inserted a row for this
  // telegramUserId under a different id between the caller's pre-read and
  // this call (RES-002). Other rows (memberships) FK to member.id, so
  // callers MUST use the returned id, never the locally generated one, for
  // any subsequent write.
  upsert(member: Member): Promise<Member>;
}

export interface MembershipRepo {
  // Cross-team lookup is intentional here — this is the ONLY port method
  // allowed to see a caller's memberships across teams, used solely for DM
  // team resolution.
  findByUser(telegramUserId: number): Promise<Membership[]>;
  get(teamId: TeamId, membershipId: MembershipId): Promise<Membership | null>;
  getByMember(
    teamId: TeamId,
    memberId: MemberId,
  ): Promise<Membership | null>;
  listByTeam(teamId: TeamId): Promise<Membership[]>;
  create(membership: Membership, audit: AuditDraft): Promise<void>;
  // Atomicity contract: when `options.requireRemainingAdmin` is set, the
  // role update and the "at least one admin remains" check MUST be applied
  // as a single indivisible operation (e.g. one conditional SQL statement:
  // `UPDATE memberships SET role=? WHERE team_id=? AND id=? AND
  // (SELECT COUNT(*) FROM memberships WHERE team_id=? AND role='admin') > 1`).
  // Correctness must NOT depend on a caller-side pre-read of the admin
  // count (that read can be stale under concurrent demotions) — the
  // precondition MUST be re-evaluated at write time and the result MUST
  // reflect whether the write actually applied.
  // `actorMembershipId` is required because audit_log.actor_membership_id
  // is a NOT NULL FK (schema) that AuditDraft alone cannot supply — the
  // caller (use case) knows who performed the change. It is intentionally
  // separate from `membershipId` (the target being changed).
  changeRole(
    teamId: TeamId,
    membershipId: MembershipId,
    role: Role,
    actorMembershipId: MembershipId,
    audit: AuditDraft,
    options?: { requireRemainingAdmin: boolean },
  ): Promise<ChangeRoleResult>;
}

export interface ChangeRoleResult {
  applied: boolean;
}

export interface ProfileRepo {
  // MUST isolate a per-field decrypt failure (design.md "PII Never
  // Logged") — one unreadable field (wrong AAD, unknown key version,
  // corrupted ciphertext) MUST NOT fail the whole listing. The broken
  // field is returned with `unreadable: true` and `value: ""` (see
  // `ProfileField.unreadable`), never dropped and never leaking ciphertext.
  list(teamId: TeamId, membershipId?: MembershipId): Promise<ProfileField[]>;
  // `actorMembershipId` is required because audit_log.actor_membership_id is
  // a NOT NULL FK (schema) that AuditDraft alone cannot supply — the caller
  // (use case) knows who performed the edit (self or admin).
  upsertField(
    teamId: TeamId,
    field: ProfileField,
    actorMembershipId: MembershipId,
    audit: AuditDraft,
  ): Promise<void>;
}

export interface DmSelectionRepo {
  get(telegramUserId: number): Promise<DmSelection | null>;
  set(selection: DmSelection): Promise<void>;
}

// design.md "Interfaces / Contracts" — the crypto adapter (`adapters/crypto`)
// implements this. AAD binds a ciphertext to its table+team+row+field so a
// value copied to another row/tenant fails to decrypt (design.md "Ciphertext
// binding"). Values stay opaque to the domain: callers compute plaintext and
// AAD, adapters own the key material.
export interface FieldCipher {
  encrypt(
    plain: string,
    aad: string,
  ): Promise<{ value: Uint8Array; keyVersion: number }>;
  // Throws FieldUnreadableError on wrong AAD, unknown key version, or any
  // other reason the ciphertext cannot be recovered.
  decrypt(value: Uint8Array, keyVersion: number, aad: string): Promise<string>;
}

export interface ChatAdminChecker {
  // MUST throw (never resolve false-on-error) so callers can distinguish
  // "verified non-admin" from "verification failed".
  isAdmin(chatId: number, userId: number): Promise<boolean>;
}

export interface Clock {
  now(): number;
}

// Delay seam: the domain owns no timers, the composition root injects one.
export type Sleep = (ms: number) => Promise<void>;

export interface IdGen {
  newId(): string;
}

export interface LogEvent {
  event: string;
  teamId?: string;
  membershipId?: string;
  field?: string;
  outcome: "ok" | "refused" | "error";
  errorCode?: string;
  // A fixed, non-sensitive failure description (e.g. a ConfigError
  // message). Never a raw error message, input value, or secret.
  reason?: string;
  // Non-2xx status of a failed page fetch (a bare number; no URL or body).
  httpStatus?: number;
  // Per-model-attempt extraction outcome of a failed analysis (field names
  // and reason codes only; never snippet or value text).
  attempts?: ExtractionAttemptDiagnostics[];
}

export interface Logger {
  log(entry: LogEvent): void;
}

// GitHub alerts (design.md "Tenancy for routing" and "Interfaces /
// Contracts"). `findTeamByOrg` is the sole cross-team lookup here —
// mirrors MembershipRepo.findByUser — because routing an inbound webhook
// starts with only an org login, before any TeamId is known. Everything
// after it takes TeamId first.
export interface GithubOrgClaimRepo {
  findTeamByOrg(orgLogin: string): Promise<TeamId | null>;
  isClaimedBy(teamId: TeamId, orgLogin: string): Promise<boolean>;
}

export interface RepoTopicLinkRepo {
  get(teamId: TeamId, repo: RepoFullName): Promise<RepoTopicLink | null>;
  // ON CONFLICT DO UPDATE thread_id (design.md "Interfaces / Contracts") —
  // re-linking an already-linked repo moves it instead of erroring.
  upsert(teamId: TeamId, link: RepoTopicLink): Promise<void>;
  remove(teamId: TeamId, repo: RepoFullName): Promise<boolean>;
  list(teamId: TeamId): Promise<RepoTopicLink[]>;
}

export interface AlertSender {
  // Throws AlertSendFailedError (never resolves false-on-error) so
  // routeGithubEvent can distinguish "delivered" from "send failed" and
  // return the "send-failed" outcome instead of a 500 (design.md "GitHub
  // route status policy").
  send(chatId: number, threadId: number, text: string, spans?: TextSpan[]): Promise<void>;
}

// Resolves a GitHub login to a team member's Telegram user id using plaintext
// `profile_fields.github_username` (never touches encrypted PII or PII_KEYRING).
export interface GithubReviewerResolver {
  findTelegramUserIdByGithubLogin(
    teamId: TeamId,
    githubLogin: string,
  ): Promise<number | null>;
}

export interface UpsertPendingReviewInput {
  repo: RepoFullName;
  prNumber: number;
  headSha: string;
  reviewerLogin: string;
  prTitle: string;
  prUrl: string;
  isDraft: boolean;
  requestedAt: number;
  lastNotifiedAt: number | null;
  updatedAt: number;
}

export interface ReviewNotificationRepo {
  upsertPending(teamId: TeamId, input: UpsertPendingReviewInput): Promise<void>;
  updateHeadSha(
    teamId: TeamId,
    repo: RepoFullName,
    prNumber: number,
    headSha: string,
    updatedAt: number,
    meta?: { prTitle?: string; prUrl?: string },
  ): Promise<void>;
  updateDraftStatus(
    teamId: TeamId,
    repo: RepoFullName,
    prNumber: number,
    isDraft: boolean,
    updatedAt: number,
    meta?: { headSha?: string; prTitle?: string; prUrl?: string },
  ): Promise<void>;
  listPendingByPr(
    teamId: TeamId,
    repo: RepoFullName,
    prNumber: number,
  ): Promise<PendingReviewNotification[]>;
  markReviewerResolved(
    teamId: TeamId,
    repo: RepoFullName,
    prNumber: number,
    reviewerLogin: string,
    updatedAt: number,
  ): Promise<void>;
  markPrClosed(
    teamId: TeamId,
    repo: RepoFullName,
    prNumber: number,
    updatedAt: number,
  ): Promise<void>;
  reopenPr(
    teamId: TeamId,
    repo: RepoFullName,
    prNumber: number,
    isDraft: boolean,
    requestedAt: number,
    updatedAt: number,
    meta?: { headSha?: string; prTitle?: string; prUrl?: string },
  ): Promise<void>;
  markRepoClosed(
    teamId: TeamId,
    repo: RepoFullName,
    updatedAt: number,
  ): Promise<void>;
  markNotified(
    teamId: TeamId,
    repo: RepoFullName,
    prNumber: number,
    reviewerLogin: string,
    notifiedAt: number,
  ): Promise<void>;
  // Cross-team scan for the scheduled stale-reminder job: returns open,
  // non-draft pending review requests for repos still linked in
  // `repo_topic_links` where `requested_at <= now - staleAfterMs` and
  // `(last_notified_at IS NULL OR last_notified_at <= now - cooldownMs)`.
  listStalePending(
    now: number,
    staleAfterMs: number,
    cooldownMs: number,
  ): Promise<PendingReviewNotification[]>;
}

// --- Hackathon analysis ports (design.md "Interfaces / Contracts") ---

// A single instance implements the static path; a second, separate
// instance implements the Browser Rendering fallback (design.md "Ports":
// "PageFetcher (static and rendered instances)"). Throws PageFetchFailedError
// or UnsafeUrlError on failure; the rendered instance also throws
// BrowserQuotaExceededError on a 429 (design.md "A 429 raises
// BrowserQuotaExceededError").
// `signal` carries the per-step timeout derived from the attempt deadline
// (design.md "Time budget": static fetch 10 s, rendered fetch 45 s) — the
// caller (analyzeHackathon) computes it from the injected Clock so the
// adapter never reads the wall clock itself.
export interface PageFetcher {
  fetch(url: string, signal: AbortSignal): Promise<string>;
}

// Safe metadata about one model response: numbers and fixed codes only,
// never any part of the content. Lets a failed parse be diagnosed without
// logging what the model said.
export interface LlmOutputMeta {
  // choices[0].finish_reason, capped; "other" when it is not a plain token.
  finishReason?: string;
  contentLength?: number;
  parseFailure?: LlmParseFailureCode;
  // true when parseFailure was reported but the object was still recovered.
  recovered?: boolean;
}

export interface LlmExtraction {
  value: unknown;
  meta?: LlmOutputMeta;
}

// Throws ExtractionFailedError or LlmQuotaExceededError. Otherwise returns
// the model's raw parsed JSON output as `value` (null when unparseable) —
// `validateExtraction` (the ONLY place a raw model response is trusted,
// hackathon/extraction.ts) decides whether it is usable — plus optional safe
// parse `meta`. `signal` carries the per-attempt LLM timeout
// (design.md "Time budget": 45 s per LLM attempt).
export interface LlmExtractor {
  extract(pageText: string, modelId: string, signal: AbortSignal): Promise<LlmExtraction>;
}

export interface HackathonAnalysisRepo {
  findBySlug(teamId: TeamId, slug: string): Promise<HackathonAnalysis | null>;
  // Used by the persisted-redelivery path (design.md "Post then mark") to
  // repost the exact analysis the job produced, instead of re-deriving it
  // by URL (RELI-002).
  findById(teamId: TeamId, id: string): Promise<HackathonAnalysis | null>;
  findByNormalizedUrl(
    teamId: TeamId,
    normalizedUrl: string,
  ): Promise<HackathonAnalysis | null>;
  // Used by linkAnalysisToTopic (PR4, spec: "One Analysis Per Topic,
  // Conflicts Move the Link") to find whichever analysis currently holds a
  // topic before moving the link. Nullable `threadId` — most rows have no
  // link at all.
  findByThreadId(
    teamId: TeamId,
    threadId: number,
  ): Promise<HackathonAnalysis | null>;
  slugExists(teamId: TeamId, slug: string): Promise<boolean>;
  // Insert-or-update by `id` (design.md "Same-URL Refresh Keeps the Slug" —
  // a refresh reuses the existing row's id and slug).
  save(analysis: HackathonAnalysis): Promise<void>;
  // listAnalyses (PR4, spec: "Listing Is Read-Only and Truncated") — every
  // stored analysis for the team, read-only.
  listByTeam(teamId: TeamId): Promise<HackathonAnalysis[]>;
  // task 5.3a (RELI-002/RESI-003): atomically clears whichever OTHER
  // analysis currently holds `threadId` for this team (if any) and sets
  // `threadId`/`pinnedMessageId` on `analysisId`, in one D1 batch — replaces
  // postAnalysisAndLinkTopic's two separate `save` calls so a crash between
  // them can never leave a topic un-linked or double-linked.
  moveTopicLink(
    teamId: TeamId,
    analysisId: string,
    threadId: number,
    pinnedMessageId: number | null,
  ): Promise<void>;
  // Clears the topic link on one analysis (unlink hackathon from topic).
  clearTopicLink(teamId: TeamId, analysisId: string): Promise<void>;
  // hackathon-participation (design.md decision 3): compare-and-set claim on
  // topic creation. Wins only when the row still holds `expectedThreadId`
  // (null, or the stale id whose verifying post reported the thread gone) and
  // no live claim exists
  // (`topic_claim_until <= now`); a win stamps `now + ttlMs`. Returns false
  // when the claim is lost.
  claimTopicCreation(
    teamId: TeamId,
    analysisId: string,
    expectedThreadId: number | null,
    now: number,
    ttlMs: number,
  ): Promise<boolean>;
  releaseTopicClaim(teamId: TeamId, analysisId: string): Promise<void>;
  setGeneralMessageId(teamId: TeamId, analysisId: string, messageId: number): Promise<void>;
}

// design.md "reserve": one atomic batch reserves the cap slot and the
// team lease together with the job insert, so a redelivery cannot
// double-count (design.md "Cap and lease"). `release` is owner-checked by
// `jobId`; `refund` only decrements `runs` (spec: "Enqueue failure",
// "job expired").
export interface AnalysisQuota {
  reserve(input: {
    team: TeamId;
    day: string;
    cap: number;
    now: number;
    leaseMs: number;
    job: NewAnalysisJob;
  }): Promise<"ok" | "busy" | "cap-reached">;
  release(
    team: TeamId,
    day: string,
    jobId: string,
    refund: boolean,
  ): Promise<void>;
}

// design.md "Job State (D1) and Idempotency" / state diagram "running
// -persist+mark (one batch)-> persisted". `persistAnalysis` replaces the
// former two-round-trip HackathonAnalysisRepo.save + AnalysisJobRepo.
// markPersisted pair (RELI-001/RESI-001 correction): a crash between two
// separate writes left the job `running` forever, so a redelivery re-ran
// fetch + LLM and wasted the free quota. It lives on AnalysisJobRepo, not
// HackathonAnalysisRepo, because the guard that gates the write — "only
// persist while the job is still running" — is a job-status concern, and
// this port already owns every other job-status transition (claim,
// markSucceeded, markFailed). Returns `false` (and performs NO write to
// either table) when the job is not `running` (e.g. already terminal);
// `markSucceeded`/`markFailed` are the two terminal transitions.
export interface AnalysisJobRepo {
  claim(id: string, now: number): Promise<ClaimResult>;
  persistAnalysis(jobId: string, analysis: HackathonAnalysis): Promise<boolean>;
  markSucceeded(id: string): Promise<void>;
  markFailed(id: string, reason: string): Promise<void>;
}

// Throws QueueSendFailedError (design.md "Interfaces / Contracts").
export interface AnalysisJobQueue {
  enqueue(message: AnalysisJobMessage): Promise<void>;
}

// Natural-language-text (design.md "Interfaces / Contracts"). Soft cap of
// successful classify calls per team per UTC day; enforced before AI.
export interface NlClassifyQuota {
  reserve(teamId: TeamId, dayUtc: string, cap: number): Promise<boolean>;
}

// Closed-enum intent classification (separate from LlmExtractor). Throws
// IntentClassificationError | ConfigError | LlmQuotaExceededError.
export interface IntentClassifier {
  classify(input: IntentClassifierInput, signal: AbortSignal): Promise<IntentResult>;
}

// Pending NL mutate confirmations (design.md "Interfaces / Contracts").
// tryConsume / cancel are CAS: win only when consumed_at IS NULL and not expired.
export interface NlConfirmationRepo {
  create(row: NlConfirmation): Promise<void>;
  findById(id: string): Promise<NlConfirmation | null>;
  findByConfirmMessage(
    chatId: number,
    confirmMessageId: number,
  ): Promise<NlConfirmation | null>;
  tryConsume(id: string, now: number): Promise<boolean>;
  cancel(id: string, now: number): Promise<boolean>;
  // Replace slots on a still-pending confirmation (disambiguation → confirm).
  updateSlots(id: string, slots: NlSlots): Promise<void>;
}

// Public GitHub repo metadata used to enrich a suggested repo (design.md
// "Data Flow": "repoLinks+metadata"). The adapter (src/adapters/github/
// repo-metadata.ts, PR8) is the only implementation; wiring this into
// analyzeHackathon is deferred past PR2 (see apply-progress deviations).
export interface RepoMetadataSource {
  fetchDescription(repo: RepoFullName): Promise<string | null>;
}

// hackathon-participation (design.md "Interfaces / Contracts").
export type TopicCreateFailure =
  | "no-rights"
  | "not-forum"
  | "rate-limited"
  | "rejected"
  | "unavailable";

// ISP port: only the use case that creates topics sees topic rights.
// `create` throws ForumTopicCreateError(failure).
// Icon hint for a new topic. The adapter looks `iconEmoji` up in Telegram's
// topic icon set; when it cannot apply the icon it names the topic
// `fallbackName` instead of `name` (the domain never learns which one won).
export interface TopicCreateOptions {
  iconEmoji: string;
  fallbackName: string;
}

export interface ForumTopicManager {
  create(chatId: number, name: string, options?: TopicCreateOptions): Promise<number>;
  // Best-effort close/reopen of an existing forum topic (same thread id).
  close(chatId: number, threadId: number): Promise<void>;
  reopen(chatId: number, threadId: number): Promise<void>;
}

// Semantic post options (hackathon-participation design.md decision 1): the
// domain never builds a keyboard. `participateSlug` asks the adapter to
// attach the participation button for that analysis; the label and the
// callback encoding stay in the adapter. `nlConfirmId` attaches Confirm /
// Cancel buttons for a pending NL mutate confirmation (`nl:ok:` / `nl:no:`).
export interface PostOptions {
  participateSlug?: string;
  nlConfirmId?: string;
  // Disambiguation buttons: `nl:p:<id>:<index>` (≤64 bytes with UUID id).
  nlPick?: { confirmId: string; labels: string[] };
  // Phase 3: attaches "Analizar PR" button to Phase 2 DM review notifications.
  analyzePr?: { repo: RepoFullName; prNumber: number };
  // Phase 3: attaches verdict action buttons (Approve / Request changes / Edit / Cancel).
  triageVerdict?: {
    verdictId: string;
    verdict: "approve" | "request_changes" | "review_locally";
    edited?: boolean;
  };
}

// design.md "Interfaces / Contracts". `post` returns the new message id
// (needed to `pin`/`unpin` it later) and throws PublishFailedError on
// failure, mirroring AlertSender.
export interface ChatPublisher {
  post(
    chatId: number,
    threadId: number | null,
    text: string,
    options?: PostOptions,
  ): Promise<number>;
  editMessage(
    chatId: number,
    messageId: number,
    text: string,
    options?: PostOptions,
  ): Promise<void>;
  pin(chatId: number, messageId: number): Promise<void>;
  unpin(chatId: number, messageId: number): Promise<void>;
  // Removes the inline keyboard from a message (throws PublishFailedError).
  clearButtons(chatId: number, messageId: number): Promise<void>;
}

// --- Feedback Inbox ports ---

export interface FeedbackFilter {
  repoHint?: string;
  status?: FeedbackStatus;
  since?: number;
  limit?: number;
}

export interface FeedbackRepo {
  save(teamId: TeamId, note: FeedbackNote): Promise<void>;
  list(teamId: TeamId, filter?: FeedbackFilter): Promise<FeedbackNote[]>;
  // Returns how many notes actually changed.
  updateStatus(teamId: TeamId, noteIds: string[], status: FeedbackStatus): Promise<number>;
}

export interface SpeechToText {
  transcribe(audioBuffer: ArrayBuffer, signal?: AbortSignal): Promise<string>;
}


// --- Task tracker port ---

export interface TrackerUser {
  id: number;
  username: string;
}

export interface TrackerWorkspace {
  id: string;
  name: string;
}

export interface TrackerList {
  id: string;
  name: string;
  space: string;
  folder: string | null;
}

export interface TrackerTask {
  name: string;
  status: string | null;
  dueDate: number | null;
  url: string;
}

export interface TrackerTaskPage {
  tasks: TrackerTask[];
  hasMore: boolean;
}

// The person's own login at the tracker. Same identity rule as TaskTracker.
export interface TrackerAccounts {
  // A single-use link the person opens to authorize.
  startConnection(telegramUserId: number): Promise<{ url: string }>;
  // Activates a pending login. Throws TrackerConfirmationError.
  confirm(telegramUserId: number, code: string): Promise<void>;
  disconnect(telegramUserId: number): Promise<void>;
}

// `telegramUserId` is the caller as Telegram authenticated them; it MUST never
// come from message text. Every method can throw the Tracker*Error family.
export interface TaskTracker {
  currentUser(telegramUserId: number): Promise<TrackerUser>;
  listWorkspaces(telegramUserId: number): Promise<TrackerWorkspace[]>;
  listTaskLists(telegramUserId: number, workspaceId: string): Promise<TrackerList[]>;
  // Open tasks of one assignee.
  listOpenTasks(
    telegramUserId: number,
    query: { workspaceId: string; assigneeId: number },
  ): Promise<TrackerTaskPage>;
  listSpaces(telegramUserId: number, workspaceId: string): Promise<TrackerSpace[]>;
  listFolders(telegramUserId: number, spaceId: string): Promise<TrackerFolder[]>;
  createTask(
    telegramUserId: number,
    task: { listId: string; name: string; description?: string },
  ): Promise<{ name: string; url: string }>;
}

export interface TrackerSpace {
  id: string;
  name: string;
}

export interface TrackerFolder {
  id: string;
  name: string;
  lists: Array<{ id: string; name: string }>;
}

// One choice of what a team follows: a whole folder (`parentId` is its space),
// a list (`folderName` is its folder, if any), a list left out of a followed
// folder (`parentId` is that folder) or an event kind (`id` is the kind).
export interface FollowedEntry {
  kind: "folder" | "list" | "excluded" | "event";
  id: string;
  name: string;
  parentId: string | null;
  folderName: string | null;
}

export interface TrackerSelectionRepo {
  get(teamId: TeamId, workspaceId: string): Promise<FollowedEntry[]>;
  // Adds or removes the entry. Setting it twice changes nothing.
  set(teamId: TeamId, workspaceId: string, entry: Pick<FollowedEntry, "kind" | "id"> & Partial<FollowedEntry>, on: boolean): Promise<void>;
}

// A short-lived cache of what was read from the tracker.
export interface TrackerCache {
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  clear(): void;
}

// Task events pushed by the tracker (issue #65). Same identity rule as
// TaskTracker; kept apart so only notifications see these operations.
export interface TrackerWebhooks {
  createWebhook(
    telegramUserId: number,
    // Covers the whole workspace.
    webhook: { workspaceId: string; endpoint: string },
  ): Promise<{ id: string; secret: string }>;
  deleteWebhook(telegramUserId: number, webhook: { workspaceId: string; webhookId: string }): Promise<void>;
  // Only the webhooks the person created. `status` is the tracker's health.
  listWebhooks(telegramUserId: number, workspaceId: string): Promise<Array<{ id: string; status: string | null }>>;
  reactivateWebhook(telegramUserId: number, webhook: { workspaceId: string; webhookId: string }): Promise<void>;
  getTask(telegramUserId: number, taskId: string): Promise<{ name: string; url: string; listId: string }>;
}

// Where a team's notifications go. `adminTelegramUserId` is the person whose
// connection reads task names.
export interface TrackerWebhook {
  teamId: TeamId;
  webhookId: string;
  workspaceId: string;
  // Empty for a Workspace webhook, filtered by the team's selection; else the
  // one list an older setup follows.
  listId: string;
  threadId: number;
  adminTelegramUserId: number;
}

export interface TrackerWebhookRepo {
  findByTeam(teamId: TeamId): Promise<TrackerWebhook | null>;
  // Cross-team on purpose: an inbound event only carries the webhook id.
  findByWebhookId(webhookId: string): Promise<TrackerWebhook | null>;
  // The signing secret, stored encrypted. Null when the webhook is gone.
  readSecret(webhook: TrackerWebhook): Promise<string | null>;
  save(webhook: TrackerWebhook, secret: string, now: number): Promise<void>;
  remove(teamId: TeamId): Promise<void>;
  // False when this change was already claimed.
  claimEvent(webhookId: string, historyItemId: string, now: number): Promise<boolean>;
}

// Which tracker user each connected member of a team is. `trackerUserId` is
// null until learned. A login is left out while its id is unknown and reading it
// failed after `failedSince`.
export interface TrackerIdentityRepo {
  listConnected(
    teamId: TeamId,
    failedSince: number,
  ): Promise<Array<{ telegramUserId: number; trackerUserId: number | null }>>;
  markLookupFailed(telegramUserId: number, now: number): Promise<void>;
  saveTrackerUserId(telegramUserId: number, trackerUserId: number): Promise<void>;
}

// Per-team task tracker configuration. The default list belongs to the chosen
// workspace, so changing the workspace clears it.
export interface TrackerSettings {
  workspaceId: string;
  listId: string | null;
  listName: string | null;
}

export interface TrackerSettingsRepo {
  get(teamId: TeamId): Promise<TrackerSettings | null>;
  setWorkspace(teamId: TeamId, workspaceId: string, now: number): Promise<void>;
  setDefaultList(
    teamId: TeamId,
    workspaceId: string,
    list: { id: string; name: string },
    now: number,
  ): Promise<void>;
}

// --- Personal Pending Items & Daily DM Digest (Phase 1) ---

export interface GithubPendingItem {
  repo: RepoFullName;
  number: number;
  title: string;
  url: string;
  updatedAt: string;
}

export interface GithubPendingItems {
  assignedIssues: GithubPendingItem[];
  reviewRequests: GithubPendingItem[];
  hasMore?: boolean;
}

// Read-only GitHub App source scoped strictly to the team's linked repos.
// Throws GithubUnavailableError on transient/API failures.
export interface GithubPendingSource {
  listPendingForUser(
    githubLogin: string,
    repos: readonly RepoFullName[],
  ): Promise<GithubPendingItems>;
  // Optional team-level batch fetch to stay well within GitHub rate limits
  // during scheduled digests (maps lowercase login -> pending items).
  listPendingForUsers?(
    githubLogins: readonly string[],
    repos: readonly RepoFullName[],
  ): Promise<Map<string, GithubPendingItems>>;
}

export interface TeamDigestSettings {
  teamId: TeamId;
  enabled: boolean;
  // Fixed UTC hour (0-23) when the daily DM digest fires for the team.
  hourUtc: number;
  updatedAt: number;
}

export interface TeamMemberRecipient {
  membershipId: MembershipId;
  memberId: MemberId;
  telegramUserId: number;
}

export interface DigestSettingsRepo {
  getTeamSettings(teamId: TeamId): Promise<TeamDigestSettings | null>;
  upsertTeamSettings(settings: TeamDigestSettings): Promise<void>;
  listEnabledTeamsForHour(hourUtc: number): Promise<TeamDigestSettings[]>;
  isUserOptedOut(teamId: TeamId, telegramUserId: number): Promise<boolean>;
  setUserOptOut(
    teamId: TeamId,
    telegramUserId: number,
    optedOut: boolean,
    now: number,
  ): Promise<void>;
  listOptedOutUserIds(teamId: TeamId): Promise<Set<number>>;
  // Lists all members of one team with their Telegram user IDs for digest delivery.
  listTeamRecipients(teamId: TeamId): Promise<TeamMemberRecipient[]>;
  // Atomically claims the daily delivery slot for (teamId, telegramUserId, utcDay).
  // Returns true if claimed now, false if already delivered on that UTC day.
  claimDailyDelivery(
    teamId: TeamId,
    telegramUserId: number,
    utcDay: string,
    now: number,
  ): Promise<boolean>;
}

// --- Phase 3: On-Demand PR Triage, Per-User Workers AI, Memory & User-Signed Reviews ---

export interface UserAiCredentials {
  accountId: string;
  apiToken: string;
}

export interface UserAiConnectionRepo {
  getCredentials(telegramUserId: number): Promise<UserAiCredentials | null>;
  saveCredentials(
    telegramUserId: number,
    credentials: UserAiCredentials,
    now: number,
  ): Promise<void>;
  deleteCredentials(telegramUserId: number): Promise<void>;
  hasConnection(telegramUserId: number): Promise<boolean>;
}

export interface UserAiConnectTokenRepo {
  create(
    telegramUserId: number,
    tokenHash: string,
    expiresAt: number,
    now: number,
  ): Promise<void>;
  // Read-only check for GET /ai/connect?token=... (does NOT consume the token).
  isValid(tokenHash: string, now: number): Promise<boolean>;
  // Atomic single-use consumption for POST /ai/connect. Returns telegramUserId or null.
  consume(tokenHash: string, now: number): Promise<number | null>;
  deleteForUser(telegramUserId: number): Promise<void>;
}

export interface TriageMemoryRepo {
  getUserMemory(telegramUserId: number): Promise<UserTriageMemory | null>;
  saveUserMemory(
    telegramUserId: number,
    memory: { preferences: string; criteria: string; skillMd: string },
    now: number,
  ): Promise<void>;
  clearUserMemory(telegramUserId: number): Promise<void>;
  getTeamBaseline(teamId: TeamId): Promise<TeamTriageBaseline | null>;
  saveTeamBaseline(teamId: TeamId, criteria: string, now: number): Promise<void>;
  getRepoRules(teamId: TeamId, repo: RepoFullName): Promise<RepoTriageRules | null>;
  saveRepoRules(
    teamId: TeamId,
    repo: RepoFullName,
    extraSensitivePaths: readonly string[],
    now: number,
  ): Promise<void>;
}

export interface UserGithubConnection {
  telegramUserId: number;
  githubLogin: string;
  accessToken: string;
  refreshToken?: string | null;
  expiresAt?: number | null;
  version?: string;
  updatedAt: number;
}

export interface UserGithubTokenMeta {
  refreshToken?: string | null;
  expiresAt?: number | null;
}

export interface UserGithubOAuthRepo {
  getConnection(telegramUserId: number): Promise<UserGithubConnection | null>;
  saveConnection(
    telegramUserId: number,
    githubLogin: string,
    accessToken: string,
    now: number,
    tokenMeta?: UserGithubTokenMeta,
  ): Promise<void>;
  claimRefresh?(
    telegramUserId: number,
    version: string,
    now: number,
    until: number,
  ): Promise<boolean>;
  releaseRefresh?(telegramUserId: number, version: string): Promise<void>;
  rotateConnection?(
    telegramUserId: number,
    version: string,
    accessToken: string,
    now: number,
    tokenMeta?: UserGithubTokenMeta,
  ): Promise<boolean>;
  removeConnectionVersion?(telegramUserId: number, version: string): Promise<void>;
  deleteConnection(telegramUserId: number): Promise<void>;
  startState(
    telegramUserId: number,
    stateHash: string,
    expiresAt: number,
  ): Promise<void>;
  takeState(stateHash: string, now: number): Promise<number | null>;
  awaitCode(
    telegramUserId: number,
    codeHash: string,
    githubLogin: string,
    accessToken: string,
    expiresAt: number,
    tokenMeta?: UserGithubTokenMeta,
  ): Promise<boolean>;
  takeCode(
    telegramUserId: number,
    codeHash: string,
    now: number,
  ): Promise<{
    githubLogin: string;
    accessToken: string;
    refreshToken?: string | null;
    expiresAt?: number | null;
  } | null>;
  removeState(telegramUserId: number): Promise<void>;
}

export interface PrTriageVerdictRepo {
  create(verdict: PrTriageVerdict): Promise<void>;
  findById(id: string): Promise<PrTriageVerdict | null>;
  findPendingEditForUser(
    telegramUserId: number,
    now: number,
  ): Promise<PrTriageVerdict | null>;
  voidActiveForPr(
    teamId: TeamId,
    repo: RepoFullName,
    prNumber: number,
    now: number,
  ): Promise<number>;
  markVoided(id: string, now: number): Promise<void>;
  claimSubmitting(
    id: string,
    telegramUserId: number,
    now: number,
  ): Promise<boolean>;
  releaseSubmitting(
    id: string,
    telegramUserId: number,
    now: number,
  ): Promise<void>;
  markPendingEdit(
    id: string,
    telegramUserId: number,
    pending: boolean,
    now: number,
  ): Promise<boolean>;
  clearPendingEditForUser(
    telegramUserId: number,
    now: number,
  ): Promise<boolean>;
  updateDraftComment(
    id: string,
    telegramUserId: number,
    draftedComment: string,
    now: number,
  ): Promise<boolean>;
  markSubmitted(
    id: string,
    telegramUserId: number,
    now: number,
  ): Promise<boolean>;
  setDmMessageId(id: string, dmMessageId: number): Promise<void>;
}

export interface PrTriageQueue {
  enqueue(message: PrTriageJobMessage): Promise<void>;
}

export interface PerUserWorkersAiClient {
  runChat(
    credentials: UserAiCredentials,
    modelId: string,
    messages: ReadonlyArray<{ role: "system" | "user"; content: string }>,
    signal: AbortSignal,
  ): Promise<string>;
}

export interface GithubPrReader {
  getPullRequest(repo: RepoFullName, prNumber: number): Promise<PrTriageMetadata>;
}

export interface GithubUserReviewClient {
  getPullRequestHeadSha(
    accessToken: string,
    repo: RepoFullName,
    prNumber: number,
  ): Promise<string>;
  submitReview(
    accessToken: string,
    input: {
      repo: RepoFullName;
      prNumber: number;
      commitId: string;
      event: "APPROVE" | "REQUEST_CHANGES";
      body: string;
    },
  ): Promise<void>;
}
