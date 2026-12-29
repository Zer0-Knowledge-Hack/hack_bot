import { Api } from "grammy";
import { createAesGcmCipher } from "./adapters/crypto/aes-gcm-cipher";
import { parseKeyRing } from "./adapters/crypto/key-ring";
import { launchPuppeteerBrowser } from "./adapters/browser/puppeteer-launch";
import { createRenderedFetcher, type BrowserLaunch } from "./adapters/browser/rendered-fetcher";
import { createD1AnalysisJobRepo } from "./adapters/d1/analysis-job-repo";
import { createD1AnalysisQuota } from "./adapters/d1/analysis-quota";
import { createD1HackathonAnalysisRepo } from "./adapters/d1/hackathon-analysis-repo";
import { createD1NlClassifyQuota } from "./adapters/d1/nl-classify-quota";
import { createD1NlConfirmationRepo } from "./adapters/d1/nl-confirmation-repo";
import { createD1FeedbackRepo } from "./adapters/d1/feedback-repo";
import { createStaticFetcher } from "./adapters/http/safe-fetcher";
import { createQueueAnalysisJobQueue } from "./adapters/queue/analysis-job-queue";
import { createWorkersAiExtractor } from "./adapters/llm/workers-ai-extractor";
import { createWorkersAiIntentClassifier } from "./adapters/llm/workers-ai-intent-classifier";
import { createWorkersAiWhisper } from "./adapters/llm/workers-ai-whisper";
import { createWorkersAiFeedbackSynthesizer } from "./adapters/llm/workers-ai-feedback-synthesizer";
import { createTelegramVoiceDownloader } from "./adapters/telegram/voice";
import { createD1DmSelectionRepo } from "./adapters/d1/dm-selection-repo";
import { createD1DigestSettingsRepo } from "./adapters/d1/digest-settings-repo";
import { createD1GithubOrgClaimRepo } from "./adapters/d1/github-org-claim-repo";
import { createD1MemberRepo } from "./adapters/d1/member-repo";
import { createD1MembershipRepo } from "./adapters/d1/membership-repo";
import { createD1ProfileRepo } from "./adapters/d1/profile-repo";
import { createD1RepoTopicLinkRepo } from "./adapters/d1/repo-topic-link-repo";
import {
  createD1GithubReviewerResolver,
  createD1ReviewNotificationRepo,
} from "./adapters/d1/review-notification-repo";
import { createD1TeamRepo } from "./adapters/d1/team-repo";
import { createSafeLogger } from "./adapters/log/safe-logger";
import { createClickUpAccessTokens } from "./adapters/clickup/access-tokens";
import { createClickUpAccounts } from "./adapters/clickup/accounts";
import { createD1ClickUpConnectRepo } from "./adapters/d1/clickup-connect-repo";
import { createD1TrackerSelectionRepo } from "./adapters/d1/clickup-selection-repo";
import { createTtlCache } from "./domain/tracker-cache";
import { createD1TrackerSettingsRepo } from "./adapters/d1/clickup-settings-repo";
import { createD1TrackerWebhookRepo } from "./adapters/d1/clickup-webhook-repo";
import type { AnnounceTrackerEventDeps } from "./domain/usecases/announce-tracker-event";
import { createClickUpTaskTracker } from "./adapters/clickup/mcp-task-tracker";
import { createClickUpOAuth } from "./adapters/clickup/oauth";
import { createD1ClickUpConnectionRepo, createD1TrackerIdentityRepo } from "./adapters/d1/clickup-connection-repo";
import { createTelegramAlertSender } from "./adapters/telegram/alert-sender";
import { createBot } from "./adapters/telegram/bot";
import { createTelegramChatPublisher } from "./adapters/telegram/chat-publisher";
import { createTelegramForumTopicManager } from "./adapters/telegram/forum-topic-manager";
import { createChatAdminChecker } from "./adapters/telegram/chat-admin-checker";
import { registerCommands } from "./adapters/telegram/commands";
import { formatDailyDigest } from "./adapters/telegram/pending-format";
import { createGithubAppAuth, type GithubAppAuth } from "./adapters/github/app-auth";
import { createGithubPrReader } from "./adapters/github/pr-reader";
import { createGithubRestClient } from "./adapters/github/rest-client";
import {
  createGithubUserAccounts,
  createGithubUserReviewClient,
  type GithubUserAccounts,
} from "./adapters/github/user-oauth";
import { createD1PrTriageVerdictRepo } from "./adapters/d1/pr-triage-verdict-repo";
import { createD1TriageMemoryRepo } from "./adapters/d1/triage-memory-repo";
import {
  createD1UserAiConnectTokenRepo,
  createD1UserAiConnectionRepo,
} from "./adapters/d1/user-ai-connection-repo";
import { createD1UserGithubOAuthRepo } from "./adapters/d1/user-github-oauth-repo";
import {
  createUserAiOnboarding,
  type UserAiOnboarding,
} from "./adapters/http/ai-connect-page";
import { createWorkersAiRestClient } from "./adapters/llm/workers-ai-rest-client";
import { createQueuePrTriageQueue } from "./adapters/queue/pr-triage-job-queue";
import { createTelegramDocumentDownloader } from "./adapters/telegram/triage-commands";
import { ConfigError } from "./config-error";
import type { ChatPublisher, FieldCipher, GithubPendingSource, GithubPrReader, PerUserWorkersAiClient, TaskTracker } from "./domain/ports";
import type {
  NotifyPendingReviewsDeps,
  RemindStaleReviewsDeps,
} from "./domain/usecases/notify-pending-reviews";
import type { RunDailyDigestDeps } from "./domain/usecases/run-daily-digest";
import type { RunHackathonJobDeps } from "./domain/usecases/run-hackathon-job";
import type { RunPrTriageDeps } from "./domain/usecases/run-pr-triage";
import type { RouteGithubEventDeps } from "./domain/usecases/route-github-event";
import type { BotFullInfo } from "grammy/types";
import type { Env } from "./env";

// Composition root: wires env bindings -> adapters -> use cases for one
// request (design.md "src/composition.ts"). No module-level mutable
// request state, with ONE deliberate exception: `PII_KEYRING` parsing and
// the AES-GCM cipher it builds are cached per isolate, keyed by the raw
// secret value, so keys are not re-imported on every request
// (workers-best-practices "module-level mutable request state" is about
// request-scoped data — a secret's derived key material is isolate-scoped
// and immutable for the isolate's lifetime, which is the intended
// exception here).
const cipherCache = new Map<string, FieldCipher>();
// Isolate-scoped GitHub App auth cache so installation access tokens are reused
// across requests within the same isolate (keyed by appId + installationId + key).
const githubAppAuthCache = new Map<string, GithubAppAuth>();

function getOrBuildCipher(rawKeyRing: string): FieldCipher {
  const cached = cipherCache.get(rawKeyRing);
  if (cached) return cached;
  // parseKeyRing / createAesGcmCipher throw on a missing or malformed
  // secret — fail closed. A failed build is never cached, so a later
  // request with a corrected secret is not stuck on the earlier failure.
  const cipher = createAesGcmCipher(parseKeyRing(rawKeyRing));
  cipherCache.set(rawKeyRing, cipher);
  return cipher;
}

// Plain function values, not classes with hidden state — safe to reuse
// across requests since neither closes over any request-specific value.
const idGen = { newId: () => crypto.randomUUID() };
const clock = { now: () => Date.now() };

// A raw JSON.parse SyntaxError can quote the input, so it is replaced by a
// ConfigError with a fixed message that is safe to log. The shape check
// covers the fields grammY reads from its cached getMe result (the bot's
// id, and its username for command matching).
function parseBotInfo(raw: string): BotFullInfo {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError("BOT_INFO var is not valid JSON");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    typeof (parsed as { id?: unknown }).id !== "number" ||
    typeof (parsed as { username?: unknown }).username !== "string"
  ) {
    throw new ConfigError(
      "BOT_INFO var must be a getMe object with a numeric id and a string username",
    );
  }
  return parsed as BotFullInfo;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const httpFetch = (request: Request) => fetch(request);

function httpsUrl(value: string | undefined): URL | undefined {
  const text = value?.trim() ?? "";
  return URL.canParse(text) && text.startsWith("https://") ? new URL(text) : undefined;
}

// Per isolate and best effort: it only spares repeated reads of folders and lists.
export const trackerCache = createTtlCache(clock, 60_000);

// Fail closed: without both URLs there is no ClickUp login, and only the
// ClickUp features report "not configured".
export function buildClickUp(env: Env) {
  const server = httpsUrl(env.CLICKUP_MCP_URL);
  const bot = httpsUrl(env.BOT_PUBLIC_URL);
  if (!server || !bot) return undefined;
  const oauth = createClickUpOAuth({
    serverUrl: server.origin,
    redirectUri: `${bot.origin}/clickup/callback`,
    fetch: httpFetch,
  });
  const connections = createD1ClickUpConnectionRepo(env.DB);
  const cipher = getOrBuildCipher(env.PII_KEYRING);
  const tokens = createClickUpAccessTokens({ repo: connections, cipher, oauth, clock, sleep });
  const accounts = createClickUpAccounts({
    repo: createD1ClickUpConnectRepo(env.DB),
    connections,
    tokens,
    cipher,
    oauth,
    clock,
  });
  const tracker = createClickUpTaskTracker({ serverUrl: server.origin, accessToken: tokens.get, fetch: httpFetch });
  const webhooks = {
    api: tracker,
    repo: createD1TrackerWebhookRepo(env.DB, cipher),
    endpoint: `${bot.origin}/clickup/webhook`,
  };
  return { accounts, tokens, tracker, webhooks };
}

// Like the GitHub route: a bare `Api`, no `Bot`.
export function buildClickUpNotifier(
  env: Env,
  clickUp: NonNullable<ReturnType<typeof buildClickUp>>,
  keepAlive: AnnounceTrackerEventDeps["keepAlive"],
): AnnounceTrackerEventDeps {
  return {
    tracker: clickUp.webhooks.api,
    trackerWebhookRepo: clickUp.webhooks.repo,
    trackerSettingsRepo: createD1TrackerSettingsRepo(env.DB),
    trackerSelectionRepo: createD1TrackerSelectionRepo(env.DB),
    trackerCache,
    trackerIdentityRepo: createD1TrackerIdentityRepo(env.DB),
    teamRepo: createD1TeamRepo(env.DB, idGen, clock),
    alertSender: createTelegramAlertSender(new Api(env.BOT_TOKEN)),
    clock,
    logger: createSafeLogger(),
    sleep,
    keepAlive,
  };
}

export function buildTaskTracker(env: Env): TaskTracker | undefined {
  return buildClickUp(env)?.tracker;
}

function getOrBuildGithubAppAuth(
  env: Env,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
): GithubAppAuth | undefined {
  const appId = env.GITHUB_APP_ID?.trim() ?? "";
  const privateKeyPem = env.GITHUB_APP_PRIVATE_KEY?.trim() ?? "";
  const installationId = env.GITHUB_APP_INSTALLATION_ID?.trim() ?? "";
  if (!appId || !privateKeyPem || !installationId) return undefined;

  const cacheKey = `${appId}|${installationId}|${privateKeyPem}`;
  let auth = githubAppAuthCache.get(cacheKey);
  if (!auth) {
    auth = createGithubAppAuth(
      { appId, privateKeyPem, installationId },
      { fetch: fetchFn, clock },
    );
    githubAppAuthCache.set(cacheKey, auth);
  }
  return auth;
}

// Fail gracefully: when any GitHub App credential is missing/blank, returns
// undefined so `/pending` and the daily digest continue serving ClickUp tasks.
export function buildGithubPendingSource(
  env: Env,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
): GithubPendingSource | undefined {
  const auth = getOrBuildGithubAppAuth(env, fetchFn);
  if (!auth) return undefined;
  return createGithubRestClient({ auth, fetch: fetchFn });
}

export function buildUserAiOnboarding(env: Env): UserAiOnboarding | undefined {
  const bot = httpsUrl(env.BOT_PUBLIC_URL);
  if (!bot) return undefined;
  const cipher = getOrBuildCipher(env.PII_KEYRING);
  return createUserAiOnboarding({
    tokenRepo: createD1UserAiConnectTokenRepo(env.DB),
    connectionRepo: createD1UserAiConnectionRepo(env.DB, cipher),
    publicOrigin: bot.origin,
    clock,
  });
}

export function buildUserGithubAccounts(
  env: Env,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
): GithubUserAccounts | undefined {
  const bot = httpsUrl(env.BOT_PUBLIC_URL);
  const clientId = env.GITHUB_OAUTH_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.GITHUB_OAUTH_CLIENT_SECRET?.trim() ?? "";
  if (!bot || !clientId || !clientSecret) return undefined;
  const cipher = getOrBuildCipher(env.PII_KEYRING);
  return createGithubUserAccounts({
    clientId,
    clientSecret,
    redirectUri: `${bot.origin}/github/callback`,
    repo: createD1UserGithubOAuthRepo(env.DB, cipher),
    clock,
    fetch: fetchFn,
  });
}

export function buildBot(env: Env) {
  const cipher = getOrBuildCipher(env.PII_KEYRING);
  const logger = createSafeLogger();

  const teamRepo = createD1TeamRepo(env.DB, idGen, clock);
  const memberRepo = createD1MemberRepo(env.DB);
  const membershipRepo = createD1MembershipRepo(env.DB, idGen, clock);
  const profileRepo = createD1ProfileRepo(env.DB, idGen, clock, cipher);
  const dmSelectionRepo = createD1DmSelectionRepo(env.DB);
  const githubOrgClaimRepo = createD1GithubOrgClaimRepo(env.DB);
  const repoTopicLinkRepo = createD1RepoTopicLinkRepo(env.DB);

  const bot = createBot(env.BOT_TOKEN, parseBotInfo(env.BOT_INFO));
  const chatAdminChecker = createChatAdminChecker(bot.api);
  // Producer side of the hackathon analysis (design.md "Config errors": no
  // eager validation here — a missing queue surfaces as a
  // QueueSendFailedError refusal on `/hackathon <url>` only, never as a
  // broken bot).
  const analysisJobQueue = createQueueAnalysisJobQueue(env.HACKATHON_QUEUE);
  const nlModelPrimary = env.NL_MODEL_PRIMARY?.trim() ?? "";

  const feedbackRepo = createD1FeedbackRepo(env.DB);
  const speechToText = createWorkersAiWhisper({
    run: (model, inputs, options) => env.AI.run(model, inputs, options),
  });
  const voiceDownloader = createTelegramVoiceDownloader(bot.api, env.BOT_TOKEN);
  const feedbackSynthesizer = createWorkersAiFeedbackSynthesizer({
    run: (model, inputs, options) => env.AI.run(model, inputs, options),
    modelId: nlModelPrimary,
  });
  const clickUp = buildClickUp(env);
  const githubPendingSource = buildGithubPendingSource(env);
  const digestSettingsRepo = createD1DigestSettingsRepo(env.DB);
  const userAiConnectionRepo = createD1UserAiConnectionRepo(env.DB, cipher);
  const userAiOnboarding = buildUserAiOnboarding(env);
  const userGithubOAuthRepo = createD1UserGithubOAuthRepo(env.DB, cipher);
  const userGithubAccounts = buildUserGithubAccounts(env);
  const githubUserReviewClient = createGithubUserReviewClient({
    fetch: (input, init) => fetch(input, init),
  });
  const triageMemoryRepo = createD1TriageMemoryRepo(env.DB);
  const prTriageVerdictRepo = createD1PrTriageVerdictRepo(env.DB);
  const prTriageQueue = env.PR_TRIAGE_QUEUE
    ? createQueuePrTriageQueue(env.PR_TRIAGE_QUEUE)
    : undefined;
  const documentDownloader = createTelegramDocumentDownloader(bot.api, env.BOT_TOKEN);

  registerCommands(bot, {
    teamRepo,
    memberRepo,
    membershipRepo,
    profileRepo,
    dmSelectionRepo,
    chatAdminChecker,
    githubOrgClaimRepo,
    repoTopicLinkRepo,
    reviewNotificationRepo: createD1ReviewNotificationRepo(env.DB),
    hackathonAnalysisRepo: createD1HackathonAnalysisRepo(env.DB),
    analysisQuota: createD1AnalysisQuota(env.DB),
    analysisJobRepo: createD1AnalysisJobRepo(env.DB, clock),
    analysisJobQueue,
    chatPublisher: createTelegramChatPublisher(bot.api),
    forumTopicManager: createTelegramForumTopicManager(bot.api),
    sleep,
    clock,
    idGen,
    logger,
    nlClassifyQuota: createD1NlClassifyQuota(env.DB),
    nlConfirmationRepo: createD1NlConfirmationRepo(env.DB),
    intentClassifier: createWorkersAiIntentClassifier({
      run: (model, inputs, options) => env.AI.run(model, inputs, options),
      modelId: nlModelPrimary,
    }),
    nlModelPrimary,
    taskTracker: clickUp?.tracker,
    trackerAccounts: clickUp?.accounts,
    trackerWebhooks: clickUp?.webhooks,
    trackerSelectionRepo: createD1TrackerSelectionRepo(env.DB),
    trackerCache,
    trackerSettingsRepo: createD1TrackerSettingsRepo(env.DB),
    feedbackRepo,
    speechToText,
    voiceDownloader,
    feedbackSynthesizer,
    githubPendingSource,
    digestSettingsRepo,
    userAiConnectionRepo,
    userAiOnboarding,
    userGithubAccounts,
    userGithubOAuthRepo,
    githubUserReviewClient,
    triageMemoryRepo,
    prTriageVerdictRepo,
    prTriageQueue,
    documentDownloader,
  });

  return bot;
}

// design.md "Sender": `new Api(BOT_TOKEN)` here, no `Bot` and no
// `PII_KEYRING` on this route — a broken keyring would otherwise break
// GitHub alerts too, and this composition path never touches PII fields.
export function buildGithubRouter(env: Env): RouteGithubEventDeps {
  const api = new Api(env.BOT_TOKEN);

  return {
    githubOrgClaimRepo: createD1GithubOrgClaimRepo(env.DB),
    repoTopicLinkRepo: createD1RepoTopicLinkRepo(env.DB),
    teamRepo: createD1TeamRepo(env.DB, idGen, clock),
    alertSender: createTelegramAlertSender(api),
  };
}

// Same no-Bot, no-PII_KEYRING boundary as `buildGithubRouter`: resolves
// plaintext `github_username` only and sends DMs via a bare `Api`.
export function buildGithubReviewNotifier(env: Env): NotifyPendingReviewsDeps {
  const api = new Api(env.BOT_TOKEN);

  return {
    reviewNotificationRepo: createD1ReviewNotificationRepo(env.DB),
    githubReviewerResolver: createD1GithubReviewerResolver(env.DB),
    chatPublisher: createTelegramChatPublisher(api),
    prTriageVerdictRepo: createD1PrTriageVerdictRepo(env.DB),
    clock,
  };
}

export function buildStaleReviewReminder(env: Env): RemindStaleReviewsDeps {
  const api = new Api(env.BOT_TOKEN);

  return {
    reviewNotificationRepo: createD1ReviewNotificationRepo(env.DB),
    githubReviewerResolver: createD1GithubReviewerResolver(env.DB),
    chatPublisher: createTelegramChatPublisher(api),
    clock,
    logger: createSafeLogger(),
  };
}

// Test seams: the production defaults are the real Telegram publisher and
// the @cloudflare/puppeteer launch; a test may replace either.
export interface HackathonConsumerAdapters {
  chatPublisher: ChatPublisher;
  launchBrowser: BrowserLaunch;
}

// design.md "File Changes": no `Bot` and no `PII_KEYRING` on the consumer
// path — a broken keyring must not stop analyses, and this path never
// touches PII fields (mirrors `buildGithubRouter`: `new Api(BOT_TOKEN)`).
// Unset models are NOT rejected here (R4-001): they are passed through blank
// and `runHackathonJob` raises the ConfigError inside its own error handling,
// so the job ends terminally (reply, refund, markFailed) instead of the queue
// handler retrying a composition failure until the message is dropped.
export function buildHackathonConsumer(
  env: Env,
  adapters: Partial<HackathonConsumerAdapters> = {},
): RunHackathonJobDeps {
  const primaryModel = env.HACKATHON_MODEL_PRIMARY?.trim() ?? "";
  const fallbackModel = env.HACKATHON_MODEL_FALLBACK?.trim() ?? "";

  return {
    analysisJobRepo: createD1AnalysisJobRepo(env.DB, clock),
    analysisQuota: createD1AnalysisQuota(env.DB),
    hackathonAnalysisRepo: createD1HackathonAnalysisRepo(env.DB),
    repoTopicLinkRepo: createD1RepoTopicLinkRepo(env.DB),
    staticFetcher: createStaticFetcher({ fetch: (input, init) => fetch(input, init) }),
    renderedFetcher: createRenderedFetcher({
      launch: adapters.launchBrowser ?? launchPuppeteerBrowser,
      binding: env.BROWSER,
    }),
    llmExtractor: createWorkersAiExtractor({
      run: (model, inputs, options) => env.AI.run(model, inputs, options),
    }),
    chatPublisher: adapters.chatPublisher ?? createTelegramChatPublisher(new Api(env.BOT_TOKEN)),
    clock,
    idGen,
    logger: createSafeLogger(),
    primaryModel,
    fallbackModel,
  };
}

export interface PrTriageConsumerAdapters {
  githubPrReader: GithubPrReader;
  workersAiClient: PerUserWorkersAiClient;
  chatPublisher: ChatPublisher;
}

// Composition for the dedicated `pr-triage` queue consumer. Uses per-user
// encrypted Workers AI credentials ONLY (never `env.AI`).
export function buildPrTriageConsumer(
  env: Env,
  adapters: Partial<PrTriageConsumerAdapters> = {},
): RunPrTriageDeps {
  const cipher = getOrBuildCipher(env.PII_KEYRING);
  const fetchFn: typeof fetch = (input, init) => fetch(input, init);
  let githubPrReader = adapters.githubPrReader;
  if (!githubPrReader) {
    const auth = getOrBuildGithubAppAuth(env, fetchFn);
    if (!auth) {
      throw new ConfigError("GitHub App credentials are not configured for PR triage");
    }
    githubPrReader = createGithubPrReader({ auth, fetch: fetchFn });
  }

  return {
    githubPrReader,
    userAiConnectionRepo: createD1UserAiConnectionRepo(env.DB, cipher),
    workersAiClient: adapters.workersAiClient ?? createWorkersAiRestClient({ fetch: fetchFn }),
    triageMemoryRepo: createD1TriageMemoryRepo(env.DB),
    verdictRepo: createD1PrTriageVerdictRepo(env.DB),
    chatPublisher: adapters.chatPublisher ?? createTelegramChatPublisher(new Api(env.BOT_TOKEN)),
    clock,
    idGen,
    logger: createSafeLogger(),
  };
}

export interface DailyDigestAdapters {
  chatPublisher: ChatPublisher;
  githubPendingSource?: GithubPendingSource;
}

// Composition for the hourly `scheduled()` daily DM digest.
export function buildDailyDigest(
  env: Env,
  adapters: Partial<DailyDigestAdapters> = {},
): RunDailyDigestDeps {
  const cipher = getOrBuildCipher(env.PII_KEYRING);
  const clickUp = buildClickUp(env);
  const githubPendingSource =
    "githubPendingSource" in adapters
      ? adapters.githubPendingSource
      : buildGithubPendingSource(env);

  return {
    digestSettingsRepo: createD1DigestSettingsRepo(env.DB),
    memberRepo: createD1MemberRepo(env.DB),
    membershipRepo: createD1MembershipRepo(env.DB, idGen, clock),
    profileRepo: createD1ProfileRepo(env.DB, idGen, clock, cipher),
    repoTopicLinkRepo: createD1RepoTopicLinkRepo(env.DB),
    githubOrgClaimRepo: createD1GithubOrgClaimRepo(env.DB),
    taskTracker: clickUp?.tracker,
    trackerSettingsRepo: createD1TrackerSettingsRepo(env.DB),
    githubPendingSource,
    chatPublisher: adapters.chatPublisher ?? createTelegramChatPublisher(new Api(env.BOT_TOKEN)),
    logger: createSafeLogger(),
    formatDigest: formatDailyDigest,
  };
}
