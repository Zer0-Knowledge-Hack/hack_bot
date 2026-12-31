import { feedbackCopy } from "../../../src/domain/copy";
import type { NlSlots } from "../../../src/domain/nl/intents";
import { describe, expect, it } from "vitest";
import { createSafeLogger } from "../../../src/adapters/log/safe-logger";
import { commonCopy, nlConfirmCopy, nlCopy, profileCopy } from "../../../src/adapters/telegram/copy";
import { asMemberId, asMembershipId, asTeamId } from "../../../src/domain/ids";
import { NL_CLASSIFY_DAILY_CAP } from "../../../src/domain/nl/intents";
import {
  handleNaturalLanguage,
  type HandleNaturalLanguageDeps,
  type NlCopyBag,
} from "../../../src/domain/usecases/handle-natural-language";
import {
  fakeAnalysisJobQueue,
  fakeAnalysisJobRepo,
  fakeAnalysisQuota,
  fakeChatAdminChecker,
  fakeChatPublisher,
  fakeClock,
  fakeForumTopicManager,
  fakeGithubOrgClaimRepo,
  fakeHackathonAnalysisRepo,
  fakeIdGen,
  fakeIntentClassifier,
  fakeMemberRepo,
  fakeMembershipRepo,
  fakeNlClassifyQuota,
  fakeNlConfirmationRepo,
  fakeProfileRepo,
  fakeRepoTopicLinkRepo,
  fakeSleep,
  fakeTeamRepo,
  fakeFeedbackRepo,
} from "../../fakes";

const COPY: NlCopyBag = {
  help: nlCopy.help,
  unknown: nlCopy.unknown,
  notConfigured: nlCopy.notConfigured,
  classifyFailed: nlCopy.classifyFailed,
  quota: nlCopy.quota,
  notMember: commonCopy.notMember,
  clarifySlug: nlCopy.clarifySlug,
  clarifyTopic: nlCopy.clarifyTopic,
  noTopicAnalysis: nlCopy.noTopicAnalysis,
  noAnalysis: nlCopy.noAnalysis,
  hackathonNotLinked: nlCopy.hackathonNotLinked,
  unlinkWrongTopic: nlCopy.unlinkWrongTopic,
  unlinkWrongTopicMany: nlCopy.unlinkWrongTopicMany,
  pickUnlink: nlCopy.pickUnlink,
  noLinkedMatch: nlCopy.noLinkedMatch,
  dataChannelOnly: profileCopy.dataChannelOnly,
  profileDataChannelOnly: nlConfirmCopy.profileDataChannelOnly,
  clarifyMembership: nlConfirmCopy.clarifyMembership,
  clarifyRepo: nlConfirmCopy.clarifyRepo,
  clarifyUrl: nlConfirmCopy.clarifyUrl,
  clarifyThread: nlConfirmCopy.clarifyThread,
  lexiconHint: nlConfirmCopy.lexiconHint,
  confirmPrompt: nlConfirmCopy.confirmPrompt,
  confirmSummaries: nlConfirmCopy.summaries,
  resolveCopy: {
    cancelled: nlConfirmCopy.cancelled,
    busy: nlConfirmCopy.busy,
    wrongActor: nlConfirmCopy.wrongActor,
    notMember: commonCopy.notMember,
    executeFailed: nlConfirmCopy.executeFailed,
    errorReplies: {
      AlreadyExistsError: "Ya eres miembro de este equipo.",
    },
  },
};

function seedMemberTeam(
  repos: {
    teamRepo: ReturnType<typeof fakeTeamRepo>;
    memberRepo: ReturnType<typeof fakeMemberRepo>;
    membershipRepo: ReturnType<typeof fakeMembershipRepo>;
  },
  opts: { chatId: number; userId: number; dataTopicThreadId?: number | null } = {
    chatId: 10,
    userId: 20,
  },
) {
  const teamId = asTeamId("team-nl");
  const memberId = asMemberId("member-nl");
  const membershipId = asMembershipId("mem-nl");
  repos.teamRepo.rows.push({
    id: teamId,
    chatId: opts.chatId,
    dataTopicThreadId: opts.dataTopicThreadId ?? null,
    createdAt: 0,
  });
  repos.memberRepo.rows.push({
    id: memberId,
    telegramUserId: opts.userId,
    createdAt: 0,
  });
  repos.membershipRepo.rows.push({
    id: membershipId,
    teamId,
    memberId,
    role: "member",
    joinedAt: 0,
  });
  return { teamId, membershipId };
}

function makeDeps(
  overrides: Partial<{
    nlModelPrimary: string;
    quotaAllow: boolean;
    intent: Parameters<typeof fakeIntentClassifier>[0];
  }> = {},
) {
  const teamRepo = fakeTeamRepo();
  const memberRepo = fakeMemberRepo();
  const membershipRepo = fakeMembershipRepo(memberRepo);
  const nlClassifyQuota = fakeNlClassifyQuota({ allow: overrides.quotaAllow ?? true });
  const nlConfirmationRepo = fakeNlConfirmationRepo();
  const intentClassifier = fakeIntentClassifier(overrides.intent);
  const chatPublisher = fakeChatPublisher();
  const hackathonAnalysisRepo = fakeHackathonAnalysisRepo();
  const feedbackRepo = fakeFeedbackRepo();
  const deps: HandleNaturalLanguageDeps = {
    teamRepo,
    memberRepo,
    membershipRepo,
    profileRepo: fakeProfileRepo(),
    hackathonAnalysisRepo,
    repoTopicLinkRepo: fakeRepoTopicLinkRepo(),
    githubOrgClaimRepo: fakeGithubOrgClaimRepo(),
    analysisQuota: fakeAnalysisQuota(),
    analysisJobRepo: fakeAnalysisJobRepo(),
    analysisJobQueue: fakeAnalysisJobQueue(),
    chatAdminChecker: fakeChatAdminChecker([]),
    chatPublisher,
    forumTopicManager: fakeForumTopicManager(),
    nlClassifyQuota,
    nlConfirmationRepo,
    intentClassifier,
    sleep: fakeSleep(),
    clock: fakeClock(),
    idGen: fakeIdGen(),
    logger: createSafeLogger(),
    nlModelPrimary: overrides.nlModelPrimary ?? "@cf/test/model",
    copy: COPY,
    formatRepoLinks: (links) =>
      links.length === 0 ? "none" : links.map((l) => l.repoFullName).join(","),
    formatProfiles: (_m, _f, teamId) => `profiles:${teamId}`,
    feedbackRepo,
    feedbackSynthesizer: {
      summarize: async (notes) => `Synthesized ${notes.length} notes`,
    },
  };
  return {
    deps,
    repos: { teamRepo, memberRepo, membershipRepo, hackathonAnalysisRepo, feedbackRepo },
    nlClassifyQuota,
    nlConfirmationRepo,
    intentClassifier,
    chatPublisher,
  };
}

describe("handleNaturalLanguage", () => {
  it("ignores when no team is registered for the chat", async () => {
    const { deps } = makeDeps();
    expect(
      await handleNaturalLanguage(
        {
          chatId: 99,
          threadId: null,
          callerTelegramUserId: 1,
          classifiedText: "ayuda",
        },
        deps,
      ),
    ).toEqual({ kind: "ignore" });
  });

  it("short-circuits on missing model without classifying", async () => {
    const { deps, repos, intentClassifier, nlClassifyQuota } = makeDeps({
      nlModelPrimary: "  ",
    });
    seedMemberTeam(repos);
    expect(
      await handleNaturalLanguage(
        {
          chatId: 10,
          threadId: null,
          callerTelegramUserId: 20,
          classifiedText: "ayuda",
        },
        deps,
      ),
    ).toEqual({ kind: "reply", text: COPY.notConfigured });
    expect(intentClassifier.calls).toHaveLength(0);
    expect(nlClassifyQuota.reserved).toHaveLength(0);
  });

  it("short-circuits on quota exhaustion without classifying", async () => {
    const { deps, repos, intentClassifier } = makeDeps({ quotaAllow: false });
    seedMemberTeam(repos);
    expect(
      await handleNaturalLanguage(
        {
          chatId: 10,
          threadId: null,
          callerTelegramUserId: 20,
          classifiedText: "hackathons",
        },
        deps,
      ),
    ).toEqual({ kind: "reply", text: COPY.quota });
    expect(intentClassifier.calls).toHaveLength(0);
  });

  it("reserves with the domain daily cap", async () => {
    const { deps, repos, nlClassifyQuota } = makeDeps();
    seedMemberTeam(repos);
    await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: null,
        callerTelegramUserId: 20,
        classifiedText: "ayuda",
      },
      deps,
    );
    expect(nlClassifyQuota.reserved[0]?.cap).toBe(NL_CLASSIFY_DAILY_CAP);
  });

  it("replies help and unknown from classifier", async () => {
    const help = makeDeps({
      intent: async () => ({ intent: "help", confidence: 0.95, slots: {} }),
    });
    seedMemberTeam(help.repos);
    expect(
      await handleNaturalLanguage(
        { chatId: 10, threadId: null, callerTelegramUserId: 20, classifiedText: "ayuda" },
        help.deps,
      ),
    ).toEqual({ kind: "reply", text: COPY.help });

    const unknown = makeDeps({
      intent: async () => ({ intent: "unknown", confidence: 0.2, slots: {} }),
    });
    seedMemberTeam(unknown.repos);
    expect(
      await handleNaturalLanguage(
        { chatId: 10, threadId: null, callerTelegramUserId: 20, classifiedText: "???" },
        unknown.deps,
      ),
    ).toEqual({ kind: "reply", text: COPY.unknown });
  });

  it("creates a confirmation for join_team without executing join", async () => {
    const { deps, repos, nlConfirmationRepo, chatPublisher } = makeDeps({
      intent: async () => ({ intent: "join_team", confidence: 0.9, slots: {} }),
    });
    seedMemberTeam(repos);
    const before = repos.membershipRepo.rows.length;
    const result = await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: null,
        callerTelegramUserId: 20,
        classifiedText: "quiero unirme",
      },
      deps,
    );
    expect(result).toEqual({ kind: "done" });
    expect(nlConfirmationRepo.rows).toHaveLength(1);
    expect(nlConfirmationRepo.rows[0]?.intent).toBe("join_team");
    expect(chatPublisher.posted[0]?.text).toContain("unirte");
    expect(chatPublisher.posted[0]?.text).toContain("sí");
    expect(chatPublisher.postOptions[0]?.nlConfirmId).toBe(nlConfirmationRepo.rows[0]?.id);
    expect(repos.membershipRepo.rows).toHaveLength(before);
  });

  it("refuses set_profile_field outside the data channel without a confirmation", async () => {
    const { deps, repos, nlConfirmationRepo } = makeDeps({
      intent: async () => ({
        intent: "set_profile_field",
        confidence: 0.9,
        slots: { profileField: "full_name", profileValue: "secret-name" },
      }),
    });
    seedMemberTeam(repos, { chatId: 10, userId: 20, dataTopicThreadId: 55 });
    expect(
      await handleNaturalLanguage(
        {
          chatId: 10,
          threadId: null,
          callerTelegramUserId: 20,
          classifiedText: "poné mi nombre",
        },
        deps,
      ),
    ).toEqual({ kind: "reply", text: COPY.profileDataChannelOnly });
    expect(nlConfirmationRepo.rows).toHaveLength(0);
  });

  it("confirm text for set_profile_field omits the profile value", async () => {
    const secret = "secret-pii-value";
    const { deps, repos, chatPublisher, nlConfirmationRepo } = makeDeps({
      intent: async () => ({
        intent: "set_profile_field",
        confidence: 0.9,
        slots: { profileField: "full_name", profileValue: secret },
      }),
    });
    seedMemberTeam(repos, { chatId: 10, userId: 20, dataTopicThreadId: 55 });
    await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: 55,
        callerTelegramUserId: 20,
        classifiedText: "mi nombre es X",
      },
      deps,
    );
    expect(chatPublisher.posted[0]?.text).not.toContain(secret);
    expect(chatPublisher.posted[0]?.text).toContain("full_name");
    expect(nlConfirmationRepo.rows[0]?.slots.profileValue).toBe(secret);
  });

  it("resolves sí reply to a pending confirm without classifying", async () => {
    const { deps, repos, nlConfirmationRepo, intentClassifier } = makeDeps();
    const { membershipId, teamId } = seedMemberTeam(repos);
    nlConfirmationRepo.rows.push({
      id: "conf-reply",
      teamId,
      chatId: 10,
      threadId: null,
      actorMembershipId: membershipId,
      intent: "join_team",
      slots: {},
      confirmMessageId: 77,
      expiresAt: deps.clock.now() + 60_000,
      consumedAt: null,
      createdAt: deps.clock.now(),
    });

    const result = await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: null,
        callerTelegramUserId: 20,
        classifiedText: "sí",
        replyToMessageId: 77,
      },
      deps,
    );
    expect(intentClassifier.calls).toHaveLength(0);
    expect(result.kind).toBe("reply");
    expect(nlConfirmationRepo.rows[0]?.consumedAt).not.toBeNull();
  });

  it("refuses show_profiles outside the data channel", async () => {
    const { deps, repos } = makeDeps({
      intent: async () => ({ intent: "show_profiles", confidence: 0.9, slots: {} }),
    });
    seedMemberTeam(repos, { chatId: 10, userId: 20, dataTopicThreadId: 55 });
    expect(
      await handleNaturalLanguage(
        {
          chatId: 10,
          threadId: null,
          callerTelegramUserId: 20,
          classifiedText: "perfiles",
        },
        deps,
      ),
    ).toEqual({ kind: "reply", text: COPY.dataChannelOnly });
  });

  it("promote_member with explicit membershipId creates a confirmation", async () => {
    const targetId = "mem-target";
    const { deps, repos, nlConfirmationRepo, chatPublisher } = makeDeps({
      intent: async () => ({
        intent: "promote_member",
        confidence: 0.9,
        slots: { membershipId: targetId },
      }),
    });
    seedMemberTeam(repos);
    repos.memberRepo.rows.push({
      id: asMemberId("member-target"),
      telegramUserId: 30,
      createdAt: 0,
    });
    repos.membershipRepo.rows.push({
      id: asMembershipId(targetId),
      teamId: asTeamId("team-nl"),
      memberId: asMemberId("member-target"),
      role: "member",
      joinedAt: 0,
    });

    const result = await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: null,
        callerTelegramUserId: 20,
        classifiedText: "promové a ese",
      },
      deps,
    );
    expect(result).toEqual({ kind: "done" });
    expect(nlConfirmationRepo.rows[0]?.slots.membershipId).toBe(targetId);
    expect(chatPublisher.posted[0]?.text).toContain(targetId);
    expect(chatPublisher.posted[0]?.text).toContain("administrador");
  });

  it("promote_member resolves reply-to-user membership without guessing names", async () => {
    const { deps, repos, nlConfirmationRepo } = makeDeps({
      intent: async () => ({
        intent: "promote_member",
        confidence: 0.9,
        slots: {},
      }),
    });
    seedMemberTeam(repos);
    repos.memberRepo.rows.push({
      id: asMemberId("member-target"),
      telegramUserId: 30,
      createdAt: 0,
    });
    repos.membershipRepo.rows.push({
      id: asMembershipId("mem-target"),
      teamId: asTeamId("team-nl"),
      memberId: asMemberId("member-target"),
      role: "member",
      joinedAt: 0,
    });

    await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: null,
        callerTelegramUserId: 20,
        classifiedText: "promovelo",
        replyFromUserId: 30,
      },
      deps,
    );
    expect(nlConfirmationRepo.rows[0]?.slots.membershipId).toBe("mem-target");
  });

  it("promote_member clarifies when target is missing or not a team member", async () => {
    const { deps, repos, nlConfirmationRepo } = makeDeps({
      intent: async () => ({
        intent: "promote_member",
        confidence: 0.9,
        slots: {},
      }),
    });
    seedMemberTeam(repos);

    expect(
      await handleNaturalLanguage(
        {
          chatId: 10,
          threadId: null,
          callerTelegramUserId: 20,
          classifiedText: "promové a alguien",
        },
        deps,
      ),
    ).toEqual({ kind: "reply", text: COPY.clarifyMembership });
    expect(nlConfirmationRepo.rows).toHaveLength(0);

    expect(
      await handleNaturalLanguage(
        {
          chatId: 10,
          threadId: null,
          callerTelegramUserId: 20,
          classifiedText: "promovelo",
          replyFromUserId: 999,
        },
        deps,
      ),
    ).toEqual({ kind: "reply", text: COPY.clarifyMembership });
    expect(nlConfirmationRepo.rows).toHaveLength(0);
  });

  it("demote_member resolves reply-to-user the same way", async () => {
    const { deps, repos, nlConfirmationRepo, chatPublisher } = makeDeps({
      intent: async () => ({
        intent: "demote_member",
        confidence: 0.9,
        slots: {},
      }),
    });
    seedMemberTeam(repos);
    repos.memberRepo.rows.push({
      id: asMemberId("member-admin2"),
      telegramUserId: 31,
      createdAt: 0,
    });
    repos.membershipRepo.rows.push({
      id: asMembershipId("mem-admin2"),
      teamId: asTeamId("team-nl"),
      memberId: asMemberId("member-admin2"),
      role: "admin",
      joinedAt: 0,
    });

    await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: null,
        callerTelegramUserId: 20,
        classifiedText: "degrada a este",
        replyFromUserId: 31,
      },
      deps,
    );
    expect(nlConfirmationRepo.rows[0]?.intent).toBe("demote_member");
    expect(nlConfirmationRepo.rows[0]?.slots.membershipId).toBe("mem-admin2");
    expect(chatPublisher.posted[0]?.text).toContain("miembro");
  });

  it("unlink_hackathon_topic resolves slug from the current topic link", async () => {
    const { deps, repos, nlConfirmationRepo, chatPublisher } = makeDeps({
      intent: async () => ({
        intent: "unlink_hackathon_topic",
        confidence: 0.92,
        slots: {},
      }),
    });
    seedMemberTeam(repos);
    repos.hackathonAnalysisRepo.rows.push({
      id: "a-meta",
      teamId: asTeamId("team-nl"),
      slug: "meta-vr",
      sourceUrl: "https://example.com/meta",
      normalizedUrl: "https://example.com/meta",
      fields: {
        name: { value: "Meta", snippet: "", confidence: 0.9 },
        format: null,
        location: null,
        teamSize: null,
        submissionDeadline: null,
        startDate: null,
        endDate: null,
        resultsDate: null,
        prizes: null,
        tracks: null,
        eligibility: null,
      },
      suggestedRepos: [],
      threadId: 77,
      pinnedMessageId: 9,
      generalMessageId: null,
      createdAt: 0,
      updatedAt: 0,
    });

    await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: 77,
        callerTelegramUserId: 20,
        classifiedText: "desvincula esta hackathon",
      },
      deps,
    );

    expect(nlConfirmationRepo.rows).toHaveLength(1);
    expect(nlConfirmationRepo.rows[0]?.intent).toBe("unlink_hackathon_topic");
    expect(nlConfirmationRepo.rows[0]?.slots.slug).toBe("meta-vr");
    expect(chatPublisher.posted[0]?.text).toContain("meta-vr");
  });

  it("unlink_hackathon_topic clarifies when the topic has no linked analysis", async () => {
    const { deps, repos, nlConfirmationRepo } = makeDeps({
      intent: async () => ({
        intent: "unlink_hackathon_topic",
        confidence: 0.9,
        slots: {},
      }),
    });
    seedMemberTeam(repos);

    expect(
      await handleNaturalLanguage(
        {
          chatId: 10,
          threadId: 77,
          callerTelegramUserId: 20,
          classifiedText: "desvincula esta",
        },
        deps,
      ),
    ).toEqual({ kind: "reply", text: COPY.noTopicAnalysis });
    expect(nlConfirmationRepo.rows).toHaveLength(0);
  });

  it("unlink_hackathon_topic hints the linked slug when this topic has none", async () => {
    const { deps, repos, nlConfirmationRepo, chatPublisher } = makeDeps({
      intent: async () => ({
        intent: "unlink_hackathon_topic",
        confidence: 0.9,
        slots: {},
      }),
    });
    seedMemberTeam(repos);
    repos.hackathonAnalysisRepo.rows.push({
      id: "a-bnb",
      teamId: asTeamId("team-nl"),
      slug: "bnb-linked",
      sourceUrl: "https://example.com/bnb",
      normalizedUrl: "https://example.com/bnb",
      fields: {
        name: { value: "BNB", snippet: "", confidence: 0.9 },
        format: null,
        location: null,
        teamSize: null,
        submissionDeadline: null,
        startDate: null,
        endDate: null,
        resultsDate: null,
        prizes: null,
        tracks: null,
        eligibility: null,
      },
      suggestedRepos: [],
      threadId: 99,
      pinnedMessageId: 1,
      generalMessageId: null,
      createdAt: 0,
      updatedAt: 0,
    });

    // Bare "esta" with exactly one team-linked analysis → confirm that one.
    await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: 77,
        callerTelegramUserId: 20,
        classifiedText: "desvincula esta hackathon",
      },
      deps,
    );
    expect(nlConfirmationRepo.rows).toHaveLength(1);
    expect(nlConfirmationRepo.rows[0]?.slots.slug).toBe("bnb-linked");
    expect(chatPublisher.posted[0]?.text).toContain("bnb-linked");
  });

  it("unlink_hackathon_topic accepts an explicit linked slug from another topic", async () => {
    const { deps, repos, nlConfirmationRepo } = makeDeps({
      intent: async () => ({
        intent: "unlink_hackathon_topic",
        confidence: 0.9,
        slots: { slug: "bnb-linked" },
      }),
    });
    seedMemberTeam(repos);
    repos.hackathonAnalysisRepo.rows.push({
      id: "a-bnb",
      teamId: asTeamId("team-nl"),
      slug: "bnb-linked",
      sourceUrl: "https://example.com/bnb",
      normalizedUrl: "https://example.com/bnb",
      fields: {
        name: { value: "BNB", snippet: "", confidence: 0.9 },
        format: null,
        location: null,
        teamSize: null,
        submissionDeadline: null,
        startDate: null,
        endDate: null,
        resultsDate: null,
        prizes: null,
        tracks: null,
        eligibility: null,
      },
      suggestedRepos: [],
      threadId: 99,
      pinnedMessageId: 1,
      generalMessageId: null,
      createdAt: 0,
      updatedAt: 0,
    });
    // Current topic is linked to a *different* hackathon — named target must win.
    repos.hackathonAnalysisRepo.rows.push({
      id: "a-other",
      teamId: asTeamId("team-nl"),
      slug: "other-hack",
      sourceUrl: "https://example.com/other",
      normalizedUrl: "https://example.com/other",
      fields: {
        name: { value: "Other", snippet: "", confidence: 0.9 },
        format: null,
        location: null,
        teamSize: null,
        submissionDeadline: null,
        startDate: null,
        endDate: null,
        resultsDate: null,
        prizes: null,
        tracks: null,
        eligibility: null,
      },
      suggestedRepos: [],
      threadId: 77,
      pinnedMessageId: 2,
      generalMessageId: null,
      createdAt: 0,
      updatedAt: 0,
    });

    await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: 77,
        callerTelegramUserId: 20,
        classifiedText: "desvincula bnb-linked",
      },
      deps,
    );
    expect(nlConfirmationRepo.rows[0]?.slots.slug).toBe("bnb-linked");
  });

  it("promote_member clarifies when membershipId is not on this team", async () => {
    const { deps, repos, nlConfirmationRepo } = makeDeps({
      intent: async () => ({
        intent: "promote_member",
        confidence: 0.9,
        slots: { membershipId: "mem-foreign" },
      }),
    });
    seedMemberTeam(repos);

    expect(
      await handleNaturalLanguage(
        {
          chatId: 10,
          threadId: null,
          callerTelegramUserId: 20,
          classifiedText: "promové a ese",
        },
        deps,
      ),
    ).toEqual({ kind: "reply", text: COPY.clarifyMembership });
    expect(nlConfirmationRepo.rows).toHaveLength(0);
  });

  it("unlink_hackathon_topic offers pick buttons when several names match", async () => {
    const { deps, repos, nlConfirmationRepo, chatPublisher } = makeDeps({
      intent: async () => ({
        intent: "unlink_hackathon_topic",
        confidence: 0.9,
        slots: { targetName: "BNB" },
      }),
    });
    seedMemberTeam(repos);
    for (const [id, slug, name, threadId] of [
      ["a1", "bnb-online", "BNB Hack Online", 11],
      ["a2", "bnb-tokenized", "BNB Hack Tokenized", 12],
    ] as const) {
      repos.hackathonAnalysisRepo.rows.push({
        id,
        teamId: asTeamId("team-nl"),
        slug,
        sourceUrl: `https://example.com/${slug}`,
        normalizedUrl: `https://example.com/${slug}`,
        fields: {
          name: { value: name, snippet: "", confidence: 0.9 },
          format: null,
          location: null,
          teamSize: null,
          submissionDeadline: null,
          startDate: null,
          endDate: null,
          resultsDate: null,
          prizes: null,
          tracks: null,
          eligibility: null,
        },
        suggestedRepos: [],
        threadId,
        pinnedMessageId: 1,
        generalMessageId: null,
        createdAt: 0,
        updatedAt: 0,
      });
    }

    const result = await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: null,
        callerTelegramUserId: 20,
        classifiedText: "desvincula la hackathon de BNB",
      },
      deps,
    );
    expect(result).toEqual({ kind: "done" });
    expect(nlConfirmationRepo.rows[0]?.slots.pickSlugs).toEqual(["bnb-online", "bnb-tokenized"]);
    expect(chatPublisher.postOptions[0]?.nlPick?.labels).toEqual([
      "BNB Hack Online",
      "BNB Hack Tokenized",
    ]);
  });

  it("lists hackathons via NL the same way as /hackathons", async () => {
    const { deps, repos } = makeDeps({
      intent: async () => ({ intent: "list_hackathons", confidence: 0.95, slots: {} }),
    });
    const { teamId } = seedMemberTeam(repos);
    repos.hackathonAnalysisRepo.rows.push({
      id: "a-list",
      teamId,
      slug: "meridian",
      sourceUrl: "https://example.com/meridian",
      normalizedUrl: "https://example.com/meridian",
      fields: {
        name: { value: "Meridian", snippet: "", confidence: 0.9 },
        format: null,
        location: null,
        teamSize: null,
        submissionDeadline: { value: "2026-12-01", snippet: "", confidence: 0.8 },
        startDate: null,
        endDate: null,
        resultsDate: null,
        prizes: null,
        tracks: null,
        eligibility: null,
      },
      suggestedRepos: [],
      threadId: null,
      pinnedMessageId: null,
      generalMessageId: null,
      createdAt: 0,
      updatedAt: 0,
    });

    const result = await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: null,
        callerTelegramUserId: 20,
        classifiedText: "qué hackathons tenemos",
      },
      deps,
    );
    expect(result.kind).toBe("reply");
    if (result.kind !== "reply") return;
    expect(result.text).toContain("meridian");
    expect(result.text).toContain("Meridian");
  });

  it("shows an analysis by slug via NL without linking", async () => {
    const { deps, repos } = makeDeps({
      intent: async () => ({
        intent: "show_hackathon",
        confidence: 0.95,
        slots: { slug: "meridian" },
      }),
    });
    const { teamId } = seedMemberTeam(repos);
    repos.hackathonAnalysisRepo.rows.push({
      id: "a-show",
      teamId,
      slug: "meridian",
      sourceUrl: "https://example.com/meridian",
      normalizedUrl: "https://example.com/meridian",
      fields: {
        name: { value: "Meridian Hack", snippet: "", confidence: 0.9 },
        format: null,
        location: null,
        teamSize: null,
        submissionDeadline: null,
        startDate: null,
        endDate: null,
        resultsDate: null,
        prizes: null,
        tracks: null,
        eligibility: null,
      },
      suggestedRepos: [],
      threadId: null,
      pinnedMessageId: null,
      generalMessageId: null,
      createdAt: 0,
      updatedAt: 0,
    });

    const result = await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: null,
        callerTelegramUserId: 20,
        classifiedText: "mostrá meridian",
      },
      deps,
    );
    expect(result.kind).toBe("reply");
    if (result.kind !== "reply") return;
    expect(result.text).toContain("meridian");
    expect(result.text).toContain("Meridian Hack");
    expect(repos.hackathonAnalysisRepo.rows[0]?.threadId).toBeNull();
  });

  it("resolves cancelar reply to a pending confirm without classifying or executing", async () => {
    const { deps, repos, nlConfirmationRepo, intentClassifier } = makeDeps();
    const { membershipId, teamId } = seedMemberTeam(repos);
    nlConfirmationRepo.rows.push({
      id: "conf-cancel",
      teamId,
      chatId: 10,
      threadId: null,
      actorMembershipId: membershipId,
      intent: "join_team",
      slots: {},
      confirmMessageId: 91,
      expiresAt: deps.clock.now() + 60_000,
      consumedAt: null,
      createdAt: deps.clock.now(),
    });
    const before = repos.membershipRepo.rows.length;

    const result = await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: null,
        callerTelegramUserId: 20,
        classifiedText: "cancelar",
        replyToMessageId: 91,
      },
      deps,
    );
    expect(intentClassifier.calls).toHaveLength(0);
    expect(result).toEqual({ kind: "reply", text: nlConfirmCopy.cancelled });
    expect(nlConfirmationRepo.rows[0]?.consumedAt).not.toBeNull();
    expect(repos.membershipRepo.rows).toHaveLength(before);
  });

  it("refuses an expired confirmation without executing the mutate", async () => {
    const { deps, repos, nlConfirmationRepo, intentClassifier } = makeDeps();
    const { membershipId, teamId } = seedMemberTeam(repos);
    nlConfirmationRepo.rows.push({
      id: "conf-expired",
      teamId,
      chatId: 10,
      threadId: null,
      actorMembershipId: membershipId,
      intent: "join_team",
      slots: {},
      confirmMessageId: 92,
      expiresAt: deps.clock.now() - 1,
      consumedAt: null,
      createdAt: deps.clock.now() - 600_000,
    });
    const before = repos.membershipRepo.rows.length;

    const result = await handleNaturalLanguage(
      {
        chatId: 10,
        threadId: null,
        callerTelegramUserId: 20,
        classifiedText: "sí",
        replyToMessageId: 92,
      },
      deps,
    );
    expect(intentClassifier.calls).toHaveLength(0);
    expect(result).toEqual({ kind: "reply", text: nlConfirmCopy.busy });
    expect(nlConfirmationRepo.rows[0]?.consumedAt).toBeNull();
    expect(repos.membershipRepo.rows).toHaveLength(before);
  });

  it("runs participateInHackathon once after NL confirm for an admin", async () => {
    const chatId = -1001234567890;
    const { deps, repos, nlConfirmationRepo, intentClassifier, chatPublisher } = makeDeps();
    const { membershipId, teamId } = seedMemberTeam(repos, { chatId, userId: 20 });
    const membership = repos.membershipRepo.rows.find((row) => row.id === membershipId);
    if (membership) membership.role = "admin";
    repos.hackathonAnalysisRepo.rows.push({
      id: "a-join",
      teamId,
      slug: "meridian",
      sourceUrl: "https://example.com/meridian",
      normalizedUrl: "https://example.com/meridian",
      fields: {
        name: { value: "Meridian", snippet: "", confidence: 0.9 },
        format: null,
        location: null,
        teamSize: null,
        submissionDeadline: null,
        startDate: null,
        endDate: null,
        resultsDate: null,
        prizes: null,
        tracks: null,
        eligibility: null,
      },
      suggestedRepos: [],
      threadId: null,
      pinnedMessageId: null,
      generalMessageId: null,
      createdAt: 0,
      updatedAt: 0,
    });
    nlConfirmationRepo.rows.push({
      id: "conf-join",
      teamId,
      chatId,
      threadId: null,
      actorMembershipId: membershipId,
      intent: "participate_hackathon",
      slots: { slug: "meridian" },
      confirmMessageId: 93,
      expiresAt: deps.clock.now() + 60_000,
      consumedAt: null,
      createdAt: deps.clock.now(),
    });

    const result = await handleNaturalLanguage(
      {
        chatId,
        threadId: null,
        callerTelegramUserId: 20,
        classifiedText: "sí",
        replyToMessageId: 93,
      },
      deps,
    );
    expect(intentClassifier.calls).toHaveLength(0);
    expect(result.kind).toBe("reply");
    if (result.kind !== "reply") return;
    expect(result.text.length).toBeGreaterThan(0);
    expect(nlConfirmationRepo.rows[0]?.consumedAt).not.toBeNull();
    expect(repos.hackathonAnalysisRepo.rows[0]?.threadId).not.toBeNull();
    expect(chatPublisher.posted.some((p) => p.threadId !== null)).toBe(true);
  });

  describe("feedback intents", () => {
    it("handles capture_feedback and stores note in inbox", async () => {
      const { deps, repos } = makeDeps({
        intent: () => ({
          intent: "capture_feedback",
          confidence: 0.9,
          slots: { feedbackText: "El login falla con 500", repo: "org/puls3" },
        }),
      });
      const { teamId } = seedMemberTeam(repos, { chatId: 10, userId: 20 });

      const result = await handleNaturalLanguage(
        {
          chatId: 10,
          threadId: null,
          callerTelegramUserId: 20,
          classifiedText: "encontré un bug: el login falla con 500 en org/puls3",
        },
        deps,
      );

      expect(result.kind).toBe("reply");
      if (result.kind !== "reply") return;
      expect(result.text).toContain("Nota guardada en el buzón");
      expect(repos.feedbackRepo.rows).toHaveLength(1);
      expect(repos.feedbackRepo.rows[0]?.rawText).toBe("El login falla con 500");
      expect(repos.feedbackRepo.rows[0]?.repoHint).toBe("org/puls3");
      expect(repos.feedbackRepo.rows[0]?.teamId).toBe(teamId);
    });

    it("handles list_feedback and returns active notes", async () => {
      const { deps, repos } = makeDeps({
        intent: () => ({
          intent: "list_feedback",
          confidence: 0.85,
          slots: {},
        }),
      });
      const { teamId, membershipId } = seedMemberTeam(repos, { chatId: 10, userId: 20 });
      await repos.feedbackRepo.save(teamId, {
        id: "note-1",
        teamId,
        authorMembershipId: membershipId,
        repoHint: "org/puls3",
        rawText: "El modal no cierra",
        sourceType: "text",
        status: "inbox",
        createdAt: 1000,
        updatedAt: 1000,
      });

      const result = await handleNaturalLanguage(
        {
          chatId: 10,
          threadId: null,
          callerTelegramUserId: 20,
          classifiedText: "qué feedback hay",
        },
        deps,
      );

      expect(result.kind).toBe("reply");
      if (result.kind !== "reply") return;
      expect(result.text).toContain("Observaciones pendientes");
      expect(result.text).toContain("El modal no cierra");
    });

    it("handles summarize_feedback and returns synthesis briefing", async () => {
      const { deps, repos } = makeDeps({
        intent: () => ({
          intent: "summarize_feedback",
          confidence: 0.85,
          slots: {},
        }),
      });
      const { teamId, membershipId } = seedMemberTeam(repos, { chatId: 10, userId: 20 });
      await repos.feedbackRepo.save(teamId, {
        id: "note-1",
        teamId,
        authorMembershipId: membershipId,
        repoHint: "org/puls3",
        rawText: "El modal no cierra",
        sourceType: "text",
        status: "inbox",
        createdAt: 1000,
        updatedAt: 1000,
      });

      const result = await handleNaturalLanguage(
        {
          chatId: 10,
          threadId: null,
          callerTelegramUserId: 20,
          classifiedText: "resumen del feedback",
        },
        deps,
      );

      expect(result.kind).toBe("reply");
      if (result.kind !== "reply") return;
      expect(result.text).toContain("Resumen de 1 observación");
      expect(result.text).toContain("Synthesized 1 notes");
    });

    it("handles archive_feedback and marks notes triaged", async () => {
      const { deps, repos } = makeDeps({
        intent: () => ({
          intent: "archive_feedback",
          confidence: 0.88,
          slots: { noteIds: ["note-1"] },
        }),
      });
      const { teamId, membershipId } = seedMemberTeam(repos, { chatId: 10, userId: 20 });
      await repos.feedbackRepo.save(teamId, {
        id: "note-1",
        teamId,
        authorMembershipId: membershipId,
        repoHint: "org/puls3",
        rawText: "El modal no cierra",
        sourceType: "text",
        status: "inbox",
        createdAt: 1000,
        updatedAt: 1000,
      });

      const result = await handleNaturalLanguage(
        {
          chatId: 10,
          threadId: null,
          callerTelegramUserId: 20,
          classifiedText: "archiva note-1",
        },
        deps,
      );

      expect(result.kind).toBe("reply");
      if (result.kind !== "reply") return;
      expect(result.text).toContain("1 observación archivada");
      expect(repos.feedbackRepo.rows[0]?.status).toBe("triaged");
    });

    describe("archive_feedback by reference or in bulk", () => {
      const A = "a1b2c3d4-0000-4000-8000-000000000001";
      const B = "a1b2c3ff-0000-4000-8000-000000000002";
      const C = "c0ffee00-0000-4000-8000-000000000003";

      async function withNotes(slots: NlSlots, ids: string[] = [A, C]) {
        const made = makeDeps({ intent: () => ({ intent: "archive_feedback", confidence: 0.9, slots }) });
        const { teamId, membershipId } = seedMemberTeam(made.repos, { chatId: 10, userId: 20 });
        const save = (id: string, repoHint: string | null = null) =>
          made.repos.feedbackRepo.save(teamId, {
            id,
            teamId,
            authorMembershipId: membershipId,
            repoHint,
            rawText: `text of ${id}`,
            sourceType: "text",
            status: "inbox",
            createdAt: 1000,
            updatedAt: 1000,
          });
        for (const id of ids) await save(id);
        const say = (classifiedText: string, replyToMessageId: number | null = null, replyToText?: string) =>
          handleNaturalLanguage(
            { chatId: 10, threadId: null, callerTelegramUserId: 20, classifiedText, replyToMessageId, replyToText, replyToBot: true },
            made.deps,
          );
        const archived = () =>
          made.repos.feedbackRepo.rows.filter((r) => r.status === "triaged").map((r) => r.id);
        return { ...made, save, say, archived };
      }

      it("archives the note whose listed short id is given", async () => {
        const bot = await withNotes({ noteIds: ["A1B2C3"] });
        expect(await bot.say("archiva a1b2c3")).toEqual({ kind: "reply", text: "1 observación archivada." });
        expect(bot.archived()).toEqual([A]);
      });

      it("archives nothing when an id is unknown, too short or matches several notes", async () => {
        for (const ref of ["ffffff", "a1b", "a1b2c3"]) {
          const bot = await withNotes({ noteIds: ["c0ffee", ref] }, [A, B, C]);
          expect(await bot.say("archiva")).toEqual({
            kind: "reply",
            text: `No encontré una sola nota pendiente con el id ${ref}. No archivé nada.`,
          });
          expect(bot.archived()).toEqual([]);
        }
      });

      it("archives the note replied to, with no id", async () => {
        const bot = await withNotes({});
        expect(await bot.say("archivá esto", 5, "✅ Nota guardada en el buzón (a1b2c3).")).toEqual({
          kind: "reply",
          text: "1 observación archivada.",
        });
        expect(bot.archived()).toEqual([A]);
      });

      it("shows the note it understood from a description before archiving it", async () => {
        const bot = await withNotes({ noteQuery: C });
        expect(await bot.say("archivá esa")).toEqual({ kind: "done" });
        expect(bot.chatPublisher.posted[0]?.text).toContain(`¿Confirmás archivar la nota «text of ${C}»?`);
        expect(bot.archived()).toEqual([]);
        await bot.say("sí", bot.nlConfirmationRepo.rows[0]!.confirmMessageId);
        expect(bot.archived()).toEqual([C]);
      });

      it("lists the candidates when a description fits several notes", async () => {
        const bot = await withNotes({ noteQuery: "text" });
        const result = await bot.say("archivá la del texto");
        expect(result).toMatchObject({ kind: "reply", text: expect.stringContaining("(a1b2c3)") });
        expect(result).toMatchObject({ kind: "reply", text: expect.stringContaining("(c0ffee)") });
        expect(bot.archived()).toEqual([]);
      });

      it("says how many candidates it left out", async () => {
        const ids = Array.from({ length: 12 }, (_, i) => `${String(i).padStart(6, "0")}-x`);
        const bot = await withNotes({ noteQuery: "text" }, ids);
        const result = await bot.say("archivá la del texto");
        expect(result).toMatchObject({ kind: "reply", text: expect.stringMatching(/\n…y 2 más\.$/) });
      });

      it("asks which note instead of offering all of them", async () => {
        const bot = await withNotes({});
        expect(await bot.say("archivá eso")).toEqual({ kind: "reply", text: feedbackCopy.whichNote });
        expect(bot.nlConfirmationRepo.rows).toEqual([]);
      });

      it("asks before archiving all, then archives only the notes it asked about", async () => {
        const bot = await withNotes({ noteScope: "all" });
        expect(await bot.say("archiva las notas")).toEqual({ kind: "done" });
        expect(bot.archived()).toEqual([]);
        const [confirmation] = bot.nlConfirmationRepo.rows;
        expect(confirmation?.intent).toBe("archive_feedback");
        expect(bot.chatPublisher.posted.map((p) => p.text)).toEqual([
          "¿Confirmás archivar 2 observaciones pendientes?\nTambién podés responder sí o cancelar a este mensaje.",
        ]);

        await bot.save("dddddd00-0000-4000-8000-000000000004");
        const result = await bot.say("sí", confirmation!.confirmMessageId);
        expect(result).toEqual({ kind: "reply", text: "2 observaciones archivadas." });
        expect(bot.archived()).toEqual([A, C]);
      });

      it("archives nothing when the bulk request is cancelled", async () => {
        const bot = await withNotes({ noteScope: "all" });
        await bot.say("archiva las notas");
        await bot.say("cancelar", bot.nlConfirmationRepo.rows[0]!.confirmMessageId);
        expect(bot.archived()).toEqual([]);
      });

      it("says the inbox is empty instead of asking", async () => {
        const bot = await withNotes({}, []);
        expect(await bot.say("archiva las notas")).toEqual({
          kind: "reply",
          text: "No hay observaciones pendientes en el buzón.",
        });
        expect(bot.nlConfirmationRepo.rows).toEqual([]);
      });
    });
  });
});
