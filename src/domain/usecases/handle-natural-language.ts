import type {
  FeedbackNote,
  FeedbackSource,
  Membership,
  ProfileField,
  RepoTopicLink,
} from "../entities";
import {
  AnalysisNotFoundError,
  ConfigError,
  IntentClassificationError,
  LlmQuotaExceededError,
  NotFoundError,
  PublishFailedError,
  UnauthorizedError,
} from "../errors";
import { asMembershipId, type MembershipId, type TeamId } from "../ids";
import { confirmSummaryFor, type NlConfirmSummaries } from "../nl/confirm-summary";
import { isNlMutateIntentId, type NlMutateIntentId } from "../nl/confirmation";
import {
  confidenceBucket,
  NL_CLASSIFY_DAILY_CAP,
  NL_CLASSIFY_TIMEOUT_MS,
  utcDayOf,
  type IntentResult,
  type NlIntentId,
  type NlSlots,
} from "../nl/intents";
import { matchConfirmLexicon } from "../nl/lexicon";
import type {
  ChatPublisher,
  Clock,
  FeedbackRepo,
  GithubOrgClaimRepo,
  GithubPendingSource,
  HackathonAnalysisRepo,
  IdGen,
  IntentClassifier,
  Logger,
  MemberRepo,
  MembershipRepo,
  NlClassifyQuota,
  NlConfirmationRepo,
  ProfileRepo,
  RepoTopicLinkRepo,
  TaskTracker,
  TeamRepo,
  TrackerSettingsRepo,
} from "../ports";
import { proposeTask } from "./propose-task";
import { listMyTasks, type MyTasksResult } from "./list-my-tasks";
import { listMyPending, type MyPendingResult } from "./list-my-pending";
import { listAnalyses } from "./list-analyses";
import { listRepoLinks } from "./list-repo-links";
import { readProfiles } from "./read-profiles";
import {
  createNlConfirmation,
  createNlDisambiguation,
  resolveNlConfirmation,
  type ResolveNlConfirmationCopy,
  type ResolveNlConfirmationDeps,
} from "./resolve-nl-confirmation";
import {
  analysisToMatchCandidate,
  matchHackathons,
} from "../nl/hackathon-match";
import { showAnalysis } from "./show-analysis";
import { showTopicAnalysis } from "./show-topic-analysis";
import { recordFeedback } from "./record-feedback";
import { listFeedback } from "./list-feedback";
import {
  synthesizeFeedback,
  type FeedbackSynthesizer,
  type SynthesizedFeedbackSummary,
} from "./synthesize-feedback";
import { archiveFeedback } from "./archive-feedback";
import { selectNotes } from "../nl/note-selection";
import { feedbackCopy, formatFeedbackDateSpan, formatShortDate } from "../copy";

export interface NlCopyBag {
  // Task tracker replies; refusals are keyed by domain error name.
  trackerErrors?: Record<string, string>;
  noDefaultList?: string;
  taskNeedsTitle?: string;
  noteNotFound?: string;
  tasksSentPrivately?: string;
  openPrivateFirst?: string;
  help: string;
  unknown: string;
  notConfigured: string;
  classifyFailed: string;
  quota: string;
  notMember: string;
  clarifySlug: string;
  clarifyTopic: string;
  noTopicAnalysis: string;
  noAnalysis: string;
  hackathonNotLinked: (slug: string) => string;
  unlinkWrongTopic: (slug: string) => string;
  unlinkWrongTopicMany: (slugs: string) => string;
  pickUnlink: string;
  noLinkedMatch: (query: string) => string;
  dataChannelOnly: string;
  profileDataChannelOnly: string;
  clarifyMembership: string;
  clarifyRepo: string;
  clarifyUrl: string;
  clarifyThread: string;
  lexiconHint: string;
  confirmPrompt: (summary: string) => string;
  confirmSummaries: NlConfirmSummaries;
  resolveCopy: ResolveNlConfirmationCopy;
  feedbackRecorded?: (id: string, repo?: string | null) => string;
  feedbackEmpty?: string;
  feedbackNoSynthesis?: string;
  feedbackArchived?: (count: number) => string;
}

export interface HandleNaturalLanguageInput {
  chatId: number;
  threadId: number | null;
  callerTelegramUserId: number;
  classifiedText: string;
  // When the user replied to a bot message — used for confirm lexicon path.
  replyToMessageId?: number | null;
  // What the replied message says, or the part of it the user quoted.
  replyToText?: string | null;
  // Whether this bot wrote the message replied to.
  replyToBot?: boolean;
  // When the user replied to another user — promote/demote target hint.
  replyFromUserId?: number | null;
  sourceType?: FeedbackSource;
}

export interface HandleNaturalLanguageDeps extends Omit<ResolveNlConfirmationDeps, "copy"> {
  teamRepo: TeamRepo;
  memberRepo: MemberRepo;
  membershipRepo: MembershipRepo;
  profileRepo: ProfileRepo;
  hackathonAnalysisRepo: HackathonAnalysisRepo;
  repoTopicLinkRepo: RepoTopicLinkRepo;
  githubOrgClaimRepo: GithubOrgClaimRepo;
  nlClassifyQuota: NlClassifyQuota;
  nlConfirmationRepo: NlConfirmationRepo;
  intentClassifier: IntentClassifier;
  chatPublisher: ChatPublisher;
  clock: Clock;
  idGen: IdGen;
  logger: Logger;
  nlModelPrimary: string;
  copy: NlCopyBag;
  formatRepoLinks: (links: RepoTopicLink[]) => string;
  formatProfiles: (
    memberships: Membership[],
    fields: ProfileField[],
    teamId: TeamId,
  ) => string;
  feedbackRepo?: FeedbackRepo;
  feedbackSynthesizer?: FeedbackSynthesizer;
  formatFeedbackList?: (notes: FeedbackNote[]) => string;
  formatFeedbackSummary?: (summary: SynthesizedFeedbackSummary) => string;
  taskTracker?: TaskTracker;
  trackerSettingsRepo?: TrackerSettingsRepo;
  formatMyTasks?: (result: MyTasksResult) => string;
  githubPendingSource?: GithubPendingSource;
  formatMyPending?: (result: MyPendingResult) => string;
}

export type HandleNaturalLanguageResult =
  | { kind: "ignore" }
  | { kind: "done" }
  | { kind: "reply"; text: string };

const EVENT = "nl-handle";

export async function handleNaturalLanguage(
  input: HandleNaturalLanguageInput,
  deps: HandleNaturalLanguageDeps,
): Promise<HandleNaturalLanguageResult> {
  const team = await deps.teamRepo.findByChatId(input.chatId);
  if (!team) return { kind: "ignore" };

  const member = await deps.memberRepo.findByTelegramUserId(input.callerTelegramUserId);
  if (!member) return { kind: "reply", text: deps.copy.notMember };
  const membership = await deps.membershipRepo.getByMember(team.id, member.id);
  if (!membership) return { kind: "reply", text: deps.copy.notMember };

  // Reply-to-confirm: lexicon path, no classify / no quota (design.md step 5).
  if (input.replyToMessageId != null) {
    const pending = await deps.nlConfirmationRepo.findByConfirmMessage(
      input.chatId,
      input.replyToMessageId,
    );
    if (pending) {
      const action = matchConfirmLexicon(input.classifiedText);
      if (!action) {
        return { kind: "reply", text: deps.copy.lexiconHint };
      }
      return resolveNlConfirmation(
        {
          chatId: input.chatId,
          callerTelegramUserId: input.callerTelegramUserId,
          confirmationId: pending.id,
          action,
          callbackMessageId: pending.confirmMessageId,
        },
        { ...deps, copy: deps.copy.resolveCopy },
      );
    }
  }

  const modelId = deps.nlModelPrimary.trim();
  if (modelId === "") {
    deps.logger.log({
      event: EVENT,
      outcome: "refused",
      errorCode: "ConfigError",
      teamId: team.id,
      reason: "nl-not-configured",
    });
    return { kind: "reply", text: deps.copy.notConfigured };
  }

  const dayUtc = utcDayOf(deps.clock.now());
  const reserved = await deps.nlClassifyQuota.reserve(
    team.id,
    dayUtc,
    NL_CLASSIFY_DAILY_CAP,
  );
  if (!reserved) {
    deps.logger.log({
      event: EVENT,
      outcome: "refused",
      errorCode: "NlQuotaReached",
      teamId: team.id,
      reason: "nl-quota",
    });
    return { kind: "reply", text: deps.copy.quota };
  }

  const inDataChannel =
    team.dataTopicThreadId !== null && input.threadId === team.dataTopicThreadId;
  const signal = AbortSignal.timeout(NL_CLASSIFY_TIMEOUT_MS);

  let classified: IntentResult;
  try {
    classified = await deps.intentClassifier.classify(
      {
        text: input.classifiedText,
        localeHint: "es",
        context: {
          inTopic: input.threadId !== null,
          inDataChannel,
          replyKind: "none",
        },
      },
      signal,
    );
  } catch (err) {
    return mapClassifyError(err, team.id, deps);
  }

  deps.logger.log({
    event: EVENT,
    outcome: "ok",
    teamId: team.id,
    reason: `intent:${classified.intent}:${confidenceBucket(classified.confidence)}`,
  });

  return dispatchIntent(classified, {
    teamId: team.id,
    actorMembershipId: membership.id,
    chatId: input.chatId,
    threadId: input.threadId,
    callerTelegramUserId: input.callerTelegramUserId,
    inDataChannel,
    replyFromUserId: input.replyFromUserId ?? null,
    replyToMessageId: input.replyToMessageId ?? null,
    replyToText: input.replyToText ?? null,
    replyToBot: input.replyToBot ?? false,
    classifiedText: input.classifiedText,
    sourceType: input.sourceType,
  }, deps);
}

function mapClassifyError(
  err: unknown,
  teamId: TeamId,
  deps: HandleNaturalLanguageDeps,
): HandleNaturalLanguageResult {
  const errorCode = err instanceof Error ? err.name : "UnknownError";
  if (err instanceof ConfigError) {
    deps.logger.log({
      event: EVENT,
      outcome: "refused",
      errorCode,
      teamId,
      reason: "nl-not-configured",
    });
    return { kind: "reply", text: deps.copy.notConfigured };
  }
  if (err instanceof LlmQuotaExceededError || err instanceof IntentClassificationError) {
    deps.logger.log({
      event: EVENT,
      outcome: "refused",
      errorCode,
      teamId,
      reason: "classify-failed",
    });
    return { kind: "reply", text: deps.copy.classifyFailed };
  }
  deps.logger.log({ event: EVENT, outcome: "error", errorCode, teamId });
  throw err;
}

interface DispatchCtx {
  teamId: TeamId;
  actorMembershipId: MembershipId;
  chatId: number;
  threadId: number | null;
  callerTelegramUserId: number;
  inDataChannel: boolean;
  replyFromUserId: number | null;
  replyToMessageId: number | null;
  replyToText: string | null;
  replyToBot: boolean;
  classifiedText: string;
  sourceType?: FeedbackSource;
}

async function dispatchIntent(
  classified: IntentResult,
  ctx: DispatchCtx,
  deps: HandleNaturalLanguageDeps,
): Promise<HandleNaturalLanguageResult> {
  const { intent, slots } = classified;

  if (intent === "help") return { kind: "reply", text: deps.copy.help };
  if (intent === "unknown") return { kind: "reply", text: deps.copy.unknown };

  if (isNlMutateIntentId(intent)) {
    return dispatchMutate(intent, slots, ctx, deps);
  }

  try {
    switch (intent) {
      case "list_hackathons": {
        const result = await listAnalyses(
          { teamId: ctx.teamId, actorMembershipId: ctx.actorMembershipId },
          deps,
        );
        return { kind: "reply", text: result.replyText };
      }
      case "show_hackathon":
        return await showHackathon(slots, ctx, deps);
      case "show_topic_hackathon":
        return await showTopic(ctx, deps);
      case "list_repos": {
        const links = await listRepoLinks(
          { teamId: ctx.teamId, actorMembershipId: ctx.actorMembershipId },
          deps,
        );
        return { kind: "reply", text: deps.formatRepoLinks(links) };
      }
      case "show_profiles":
        return await showProfiles(slots, ctx, deps);
      case "capture_feedback": {
        if (!deps.feedbackRepo) {
          return { kind: "reply", text: deps.copy.notConfigured };
        }
        const textToSave = slots.feedbackText?.trim() || ctx.classifiedText.trim();
        const note = await recordFeedback(
          {
            teamId: ctx.teamId,
            authorMembershipId: ctx.actorMembershipId,
            threadId: ctx.threadId,
            rawText: textToSave,
            repoHint: slots.repo,
            sourceType: ctx.sourceType ?? "text",
          },
          {
            feedbackRepo: deps.feedbackRepo,
            repoTopicLinkRepo: deps.repoTopicLinkRepo,
            idGen: deps.idGen,
            clock: deps.clock,
            logger: deps.logger,
          },
        );
        const copyFn = deps.copy.feedbackRecorded ?? feedbackCopy.recorded;
        return { kind: "reply", text: copyFn(note.id, note.repoHint) };
      }
      case "list_feedback": {
        if (!deps.feedbackRepo) {
          return { kind: "reply", text: deps.copy.notConfigured };
        }
        const notes = await listFeedback(
          {
            teamId: ctx.teamId,
            threadId: ctx.threadId,
            repoHint: slots.repo,
            since: slots.since,
          },
          {
            feedbackRepo: deps.feedbackRepo,
            repoTopicLinkRepo: deps.repoTopicLinkRepo,
          },
        );
        if (notes.length === 0) {
          return { kind: "reply", text: deps.copy.feedbackEmpty ?? feedbackCopy.empty };
        }
        if (deps.formatFeedbackList) {
          return { kind: "reply", text: deps.formatFeedbackList(notes) };
        }
        const lines = notes.map((n) =>
          feedbackCopy.noteLine(
            n.id,
            formatShortDate(n.createdAt),
            n.rawText,
            n.repoHint,
            n.sourceType === "voice",
          ),
        );
        const header = `📥 Observaciones pendientes (${notes.length}):`;
        return { kind: "reply", text: [header, ...lines].join("\n") };
      }
      case "summarize_feedback": {
        if (!deps.feedbackRepo || !deps.feedbackSynthesizer) {
          return { kind: "reply", text: deps.copy.notConfigured };
        }
        const summary = await synthesizeFeedback(
          {
            teamId: ctx.teamId,
            threadId: ctx.threadId,
            repoHint: slots.repo,
            since: slots.since,
          },
          {
            feedbackRepo: deps.feedbackRepo,
            repoTopicLinkRepo: deps.repoTopicLinkRepo,
            synthesizer: deps.feedbackSynthesizer,
            logger: deps.logger,
          },
        );
        if (summary.totalNotes === 0) {
          return {
            kind: "reply",
            text: deps.copy.feedbackNoSynthesis ?? feedbackCopy.noSynthesis,
          };
        }
        if (deps.formatFeedbackSummary) {
          return { kind: "reply", text: deps.formatFeedbackSummary(summary) };
        }
        const dateSpan = formatFeedbackDateSpan(summary.startDate, summary.endDate);
        const header = feedbackCopy.summaryHeader(summary.totalNotes, dateSpan, summary.repoHint);
        return { kind: "reply", text: `${header}\n\n${summary.summaryText}` };
      }
      case "archive_feedback": {
        if (!deps.feedbackRepo) {
          return { kind: "reply", text: deps.copy.notConfigured };
        }
        return await archiveNotes(slots, ctx, deps, deps.feedbackRepo);
      }
      case "list_my_tasks": {
        const {
          taskTracker,
          trackerSettingsRepo,
          formatMyTasks,
          githubPendingSource,
          formatMyPending,
        } = deps;
        // When GitHub pending source is wired alongside the combined formatter,
        // return the merged ClickUp + GitHub personal pending summary.
        if (githubPendingSource && formatMyPending) {
          const pending = await listMyPending(
            { teamId: ctx.teamId, telegramUserId: ctx.callerTelegramUserId },
            {
              memberRepo: deps.memberRepo,
              membershipRepo: deps.membershipRepo,
              profileRepo: deps.profileRepo,
              repoTopicLinkRepo: deps.repoTopicLinkRepo,
              githubOrgClaimRepo: deps.githubOrgClaimRepo,
              taskTracker,
              trackerSettingsRepo,
              githubPendingSource,
              logger: deps.logger,
            },
          );
          try {
            await deps.chatPublisher.post(
              ctx.callerTelegramUserId,
              null,
              formatMyPending(pending),
            );
          } catch (err) {
            if (!(err instanceof PublishFailedError)) throw err;
            return { kind: "reply", text: deps.copy.openPrivateFirst ?? deps.copy.unknown };
          }
          return { kind: "reply", text: deps.copy.tasksSentPrivately ?? deps.copy.unknown };
        }
        if (!taskTracker || !trackerSettingsRepo || !formatMyTasks) {
          return { kind: "reply", text: deps.copy.notConfigured };
        }
        const result = await listMyTasks(
          { teamId: ctx.teamId, telegramUserId: ctx.callerTelegramUserId },
          { taskTracker, trackerSettingsRepo },
        );
        // Natural language is only read in groups, and tasks are personal.
        try {
          await deps.chatPublisher.post(ctx.callerTelegramUserId, null, formatMyTasks(result));
        } catch (err) {
          if (!(err instanceof PublishFailedError)) throw err;
          return { kind: "reply", text: deps.copy.openPrivateFirst ?? deps.copy.unknown };
        }
        return { kind: "reply", text: deps.copy.tasksSentPrivately ?? deps.copy.unknown };
      }
      default:
        return { kind: "reply", text: deps.copy.unknown };
    }
  } catch (err) {
    return mapReadError(err, intent, ctx.teamId, deps);
  }
}

// A note pointed at by its id or by a reply is archived right away. Anything
// understood from the words is confirmed first, showing what was understood.
async function archiveNotes(
  slots: NlSlots,
  ctx: DispatchCtx,
  deps: HandleNaturalLanguageDeps,
  feedbackRepo: FeedbackRepo,
): Promise<HandleNaturalLanguageResult> {
  const say = (text: string): HandleNaturalLanguageResult => ({ kind: "reply", text });
  const pending = await feedbackRepo.list(ctx.teamId, { status: "inbox" });
  if (pending.length === 0) return say(deps.copy.feedbackEmpty ?? feedbackCopy.empty);
  const scoped = await listFeedback(
    { teamId: ctx.teamId, threadId: ctx.threadId, repoHint: slots.repo },
    { feedbackRepo, repoTopicLinkRepo: deps.repoTopicLinkRepo },
  );

  const reply = ctx.replyToText ? { text: ctx.replyToText, fromBot: ctx.replyToBot } : null;
  const selection = selectNotes({ pending, scoped, slots, reply });
  switch (selection.kind) {
    case "unknown-ref":
      return say(feedbackCopy.noteNotFound(selection.ref));
    case "no-match":
      return say(feedbackCopy.noNoteAbout(selection.query));
    case "ambiguous":
      return say(feedbackCopy.severalNotes(selection.notes));
    case "unspecified":
      return say(scoped.length === 0 ? (deps.copy.feedbackEmpty ?? feedbackCopy.empty) : feedbackCopy.whichNote);
    case "exact": {
      const { updatedCount } = await archiveFeedback(
        { teamId: ctx.teamId, noteIds: selection.notes.map((n) => n.id) },
        { feedbackRepo, logger: deps.logger },
      );
      return say((deps.copy.feedbackArchived ?? feedbackCopy.archived)(updatedCount));
    }
    case "inferred":
      return confirmArchive(selection.notes, ctx, deps);
  }
}

// The ids are fixed now, so notes added before the answer are not archived.
async function confirmArchive(
  notes: FeedbackNote[],
  ctx: DispatchCtx,
  deps: HandleNaturalLanguageDeps,
): Promise<HandleNaturalLanguageResult> {
  const [first] = notes;
  const repo = notes.every((n) => n.repoHint === first?.repoHint) ? first?.repoHint : null;
  const slots: NlSlots = { noteIds: notes.map((n) => n.id), ...(repo ? { repo } : {}) };
  const summary =
    first && notes.length === 1
      ? feedbackCopy.archiveOne(first.rawText)
      : confirmSummaryFor("archive_feedback", slots, deps.copy.confirmSummaries);
  if (!summary) return { kind: "reply", text: deps.copy.unknown };
  return createNlConfirmation(
    {
      teamId: ctx.teamId,
      chatId: ctx.chatId,
      threadId: ctx.threadId,
      actorMembershipId: ctx.actorMembershipId,
      intent: "archive_feedback",
      slots,
      confirmText: deps.copy.confirmPrompt(summary),
    },
    deps,
  );
}

async function dispatchMutate(
  intent: NlMutateIntentId,
  slots: NlSlots,
  ctx: DispatchCtx,
  deps: HandleNaturalLanguageDeps,
): Promise<HandleNaturalLanguageResult> {
  if (intent === "set_profile_field" && !ctx.inDataChannel) {
    return { kind: "reply", text: deps.copy.profileDataChannelOnly };
  }

  const resolvedSlots = await resolveMutateSlots(intent, slots, ctx, deps);
  if (resolvedSlots.kind === "clarify") {
    return { kind: "reply", text: resolvedSlots.text };
  }
  if (resolvedSlots.kind === "pick") {
    return createNlDisambiguation(
      {
        teamId: ctx.teamId,
        chatId: ctx.chatId,
        threadId: ctx.threadId,
        actorMembershipId: ctx.actorMembershipId,
        intent,
        pickSlugs: resolvedSlots.pickSlugs,
        labels: resolvedSlots.labels,
        promptText: deps.copy.pickUnlink,
      },
      deps,
    );
  }

  const summary = confirmSummaryFor(intent, resolvedSlots.slots, deps.copy.confirmSummaries);
  if (!summary) {
    return { kind: "reply", text: deps.copy.unknown };
  }

  // Never put profileValue into confirm text (only slots_json after create).
  return createNlConfirmation(
    {
      teamId: ctx.teamId,
      chatId: ctx.chatId,
      threadId: ctx.threadId,
      actorMembershipId: ctx.actorMembershipId,
      intent,
      slots: resolvedSlots.slots,
      confirmText: deps.copy.confirmPrompt(summary),
    },
    deps,
  );
}

type ResolveSlotsResult =
  | { kind: "ok"; slots: NlSlots }
  | { kind: "pick"; pickSlugs: string[]; labels: string[] }
  | { kind: "clarify"; text: string };

async function resolveMutateSlots(
  intent: NlMutateIntentId,
  slots: NlSlots,
  ctx: DispatchCtx,
  deps: HandleNaturalLanguageDeps,
): Promise<ResolveSlotsResult> {
  switch (intent) {
    case "setup_team":
    case "join_team":
      return { kind: "ok", slots };
    case "bind_data_channel":
      if (ctx.threadId === null) return { kind: "clarify", text: deps.copy.clarifyThread };
      return { kind: "ok", slots };
    case "set_profile_field":
      if (!slots.profileField || slots.profileValue === undefined) {
        return { kind: "clarify", text: deps.copy.unknown };
      }
      return { kind: "ok", slots };
    case "promote_member":
    case "demote_member": {
      if (slots.membershipId) {
        const target = await deps.membershipRepo.get(
          ctx.teamId,
          asMembershipId(slots.membershipId),
        );
        if (!target) return { kind: "clarify", text: deps.copy.clarifyMembership };
        return { kind: "ok", slots };
      }
      if (ctx.replyFromUserId != null) {
        const targetMember = await deps.memberRepo.findByTelegramUserId(ctx.replyFromUserId);
        if (!targetMember) return { kind: "clarify", text: deps.copy.clarifyMembership };
        const targetMembership = await deps.membershipRepo.getByMember(
          ctx.teamId,
          targetMember.id,
        );
        if (!targetMembership) return { kind: "clarify", text: deps.copy.clarifyMembership };
        return {
          kind: "ok",
          slots: { ...slots, membershipId: targetMembership.id },
        };
      }
      return { kind: "clarify", text: deps.copy.clarifyMembership };
    }
    case "link_repo":
      if (ctx.threadId === null) return { kind: "clarify", text: deps.copy.clarifyThread };
      if (!slots.repo) return { kind: "clarify", text: deps.copy.clarifyRepo };
      return { kind: "ok", slots };
    case "unlink_repo":
      if (!slots.repo) return { kind: "clarify", text: deps.copy.clarifyRepo };
      return { kind: "ok", slots };
    case "link_hackathon_topic": {
      if (ctx.threadId === null) return { kind: "clarify", text: deps.copy.clarifyThread };
      if (slots.slug) return { kind: "ok", slots };
      const already = await deps.hackathonAnalysisRepo.findByThreadId(ctx.teamId, ctx.threadId);
      if (already) return { kind: "ok", slots: { ...slots, slug: already.slug } };
      return { kind: "clarify", text: deps.copy.clarifySlug };
    }
    case "unlink_hackathon_topic": {
      const query = slots.slug?.trim() || slots.targetName?.trim() || "";
      const linkedRows = (await deps.hackathonAnalysisRepo.listByTeam(ctx.teamId)).filter(
        (row) => row.threadId !== null,
      );
      const linked = linkedRows.map(analysisToMatchCandidate);

      // Named unlink: match by name/slug among linked analyses. Do NOT prefer
      // the current topic link — that overrode an explicit target (review R3).
      if (query !== "") {
        const hits = matchHackathons(linked, query);
        if (hits.length === 1) {
          return { kind: "ok", slots: { ...slots, slug: hits[0]!.slug } };
        }
        if (hits.length > 1) {
          return {
            kind: "pick",
            pickSlugs: hits.map((h) => h.slug),
            labels: hits.map((h) => h.name),
          };
        }
        const bySlug = await deps.hackathonAnalysisRepo.findBySlug(ctx.teamId, query);
        if (bySlug && bySlug.threadId === null) {
          return { kind: "clarify", text: deps.copy.hackathonNotLinked(bySlug.slug) };
        }
        if (bySlug === null && slots.slug) {
          return { kind: "clarify", text: deps.copy.noAnalysis };
        }
        return { kind: "clarify", text: deps.copy.noLinkedMatch(query) };
      }

      // Bare "esta" / no name: prefer the analysis linked to the current topic.
      if (ctx.threadId !== null) {
        const byThread = await deps.hackathonAnalysisRepo.findByThreadId(
          ctx.teamId,
          ctx.threadId,
        );
        if (byThread) {
          return { kind: "ok", slots: { ...slots, slug: byThread.slug } };
        }
      }

      // Reply-to the pinned (or General) analysis message → that hackathon.
      if (ctx.replyToMessageId !== null) {
        const byMessage = linkedRows.find(
          (row) =>
            row.pinnedMessageId === ctx.replyToMessageId ||
            row.generalMessageId === ctx.replyToMessageId,
        );
        if (byMessage) {
          return { kind: "ok", slots: { ...slots, slug: byMessage.slug } };
        }
      }

      // Sole linked analysis for the team (even from another topic after a re-show).
      if (linked.length === 1) {
        return { kind: "ok", slots: { ...slots, slug: linked[0]!.slug } };
      }
      if (linked.length > 1) {
        return {
          kind: "pick",
          pickSlugs: linked.map((h) => h.slug),
          labels: linked.map((h) => h.name),
        };
      }
      if (ctx.threadId === null) {
        return { kind: "clarify", text: deps.copy.clarifyThread };
      }
      return { kind: "clarify", text: deps.copy.noTopicAnalysis };
    }
    case "request_hackathon_analysis":
      if (!slots.url) return { kind: "clarify", text: deps.copy.clarifyUrl };
      return { kind: "ok", slots };
    case "participate_hackathon":
      if (!slots.slug) return { kind: "clarify", text: deps.copy.clarifySlug };
      return { kind: "ok", slots };
    case "create_task":
      return resolveTaskSlots(slots, ctx, deps);
    default: {
      const _exhaustive: never = intent;
      return _exhaustive;
    }
  }
}

async function resolveTaskSlots(
  slots: NlSlots,
  ctx: DispatchCtx,
  deps: HandleNaturalLanguageDeps,
): Promise<ResolveSlotsResult> {
  const clarify = (text: string | undefined): ResolveSlotsResult => ({
    kind: "clarify",
    text: text ?? deps.copy.unknown,
  });
  const { taskTracker, trackerSettingsRepo, feedbackRepo } = deps;
  if (!taskTracker || !trackerSettingsRepo) return clarify(deps.copy.notConfigured);
  try {
    const proposal = await proposeTask(
      {
        teamId: ctx.teamId,
        telegramUserId: ctx.callerTelegramUserId,
        title: slots.taskTitle,
        noteRef: slots.noteIds?.[0],
      },
      { taskTracker, trackerSettingsRepo, feedbackRepo },
    );
    switch (proposal.kind) {
      case "ok":
        return { kind: "ok", slots: proposal.slots };
      case "no-list":
        return clarify(deps.copy.noDefaultList);
      case "no-title":
        return clarify(deps.copy.taskNeedsTitle);
      case "note-not-found":
        return clarify(deps.copy.noteNotFound);
    }
  } catch (err) {
    const errorCode = err instanceof Error ? err.name : "UnknownError";
    const reply = deps.copy.trackerErrors?.[errorCode];
    if (reply === undefined) throw err;
    deps.logger.log({ event: EVENT, outcome: "refused", errorCode, teamId: ctx.teamId });
    return clarify(reply);
  }
}

async function showHackathon(
  slots: NlSlots,
  ctx: DispatchCtx,
  deps: HandleNaturalLanguageDeps,
): Promise<HandleNaturalLanguageResult> {
  const slug = slots.slug?.trim();
  if (!slug) return { kind: "reply", text: deps.copy.clarifySlug };
  const result = await showAnalysis(
    { teamId: ctx.teamId, actorMembershipId: ctx.actorMembershipId, slug },
    deps,
  );
  return { kind: "reply", text: result.replyText };
}

async function showTopic(
  ctx: DispatchCtx,
  deps: HandleNaturalLanguageDeps,
): Promise<HandleNaturalLanguageResult> {
  if (ctx.threadId === null) return { kind: "reply", text: deps.copy.clarifyTopic };
  const result = await showTopicAnalysis(
    {
      teamId: ctx.teamId,
      actorMembershipId: ctx.actorMembershipId,
      threadId: ctx.threadId,
    },
    deps,
  );
  return {
    kind: "reply",
    text: result?.replyText ?? deps.copy.noTopicAnalysis,
  };
}

async function showProfiles(
  slots: NlSlots,
  ctx: DispatchCtx,
  deps: HandleNaturalLanguageDeps,
): Promise<HandleNaturalLanguageResult> {
  const targetMembershipId = slots.membershipId
    ? asMembershipId(slots.membershipId)
    : undefined;
  const fields = await readProfiles(
    {
      context: {
        kind: "group",
        chatId: ctx.chatId,
        threadId: ctx.threadId,
      },
      callerTelegramUserId: ctx.callerTelegramUserId,
      targetMembershipId,
    },
    deps,
  );
  const memberships = targetMembershipId
    ? await deps.membershipRepo.get(ctx.teamId, targetMembershipId).then((m) => (m ? [m] : []))
    : await deps.membershipRepo.listByTeam(ctx.teamId);
  return {
    kind: "reply",
    text: deps.formatProfiles(memberships, fields, ctx.teamId),
  };
}

function mapReadError(
  err: unknown,
  intent: NlIntentId,
  teamId: TeamId,
  deps: HandleNaturalLanguageDeps,
): HandleNaturalLanguageResult {
  const errorCode = err instanceof Error ? err.name : "UnknownError";
  const trackerReply = deps.copy.trackerErrors?.[errorCode];
  if (trackerReply !== undefined) {
    deps.logger.log({ event: EVENT, outcome: "refused", errorCode, teamId, reason: `intent:${intent}` });
    return { kind: "reply", text: trackerReply };
  }
  if (err instanceof UnauthorizedError) {
    deps.logger.log({
      event: EVENT,
      outcome: "refused",
      errorCode,
      teamId,
      reason: `intent:${intent}`,
    });
    return { kind: "reply", text: deps.copy.dataChannelOnly };
  }
  if (err instanceof NotFoundError) {
    deps.logger.log({
      event: EVENT,
      outcome: "refused",
      errorCode,
      teamId,
      reason: `intent:${intent}`,
    });
    return { kind: "reply", text: deps.copy.notMember };
  }
  if (err instanceof AnalysisNotFoundError) {
    deps.logger.log({
      event: EVENT,
      outcome: "refused",
      errorCode,
      teamId,
      reason: `intent:${intent}`,
    });
    return { kind: "reply", text: deps.copy.noAnalysis };
  }
  deps.logger.log({ event: EVENT, outcome: "error", errorCode, teamId });
  throw err;
}
