// Telegram commands, callbacks, DM document upload, and DM draft editing for
// Phase 3 (On-Demand PR Triage, Per-User Workers AI, Explicit Memory/Skills,
// and User-Signed GitHub Reviews).

import type { Bot, Context, NextFunction } from "grammy";
import {
  GithubUnavailableError,
  MemoryLimitExceededError,
  QueueSendFailedError,
  UnauthorizedError,
  UserGithubConfirmationError,
  UserGithubNotConnectedError,
  VerdictNotFoundError,
  VerdictStaleError,
} from "../../domain/errors";
import { parseRepoReference } from "../../domain/github";
import type { RepoFullName } from "../../domain/github";
import type { TeamId } from "../../domain/ids";
import type {
  ChatPublisher,
  Clock,
  GithubUserReviewClient,
  Logger,
  MemberRepo,
  MembershipRepo,
  PrTriageQueue,
  PrTriageVerdictRepo,
  RepoTopicLinkRepo,
  TriageMemoryRepo,
  UserAiConnectionRepo,
  UserGithubOAuthRepo,
} from "../../domain/ports";
import {
  USER_TRIAGE_MEMORY_MAX_BYTES,
  assertUserMemoryWithinLimit,
  normalizeExtraSensitivePaths,
  totalUserMemoryBytes,
  utf8ByteLength,
} from "../../domain/triage/memory";
import { sanitizeReviewComment } from "../../domain/triage/sanitizer";
import { submitPrReview } from "../../domain/usecases/submit-pr-review";
import type { GithubUserAccounts } from "../github/user-oauth";
import type { UserAiOnboarding } from "../http/ai-connect-page";
import {
  TRIAGE_ANALYZE_PREFIX,
  TRIAGE_APPROVE_PREFIX,
  TRIAGE_CANCEL_PREFIX,
  TRIAGE_EDIT_PREFIX,
  TRIAGE_REQUEST_CHANGES_PREFIX,
} from "./chat-publisher";
import { isPrivateChat } from "./team-picker";

export interface TriageDocumentDownloader {
  downloadText(fileId: string, maxBytes: number): Promise<string>;
}

export interface TriageCommandDeps {
  memberRepo: MemberRepo;
  membershipRepo: MembershipRepo;
  repoTopicLinkRepo: RepoTopicLinkRepo;
  userAiConnectionRepo?: UserAiConnectionRepo;
  userAiOnboarding?: UserAiOnboarding;
  userGithubAccounts?: GithubUserAccounts;
  userGithubOAuthRepo?: UserGithubOAuthRepo;
  githubUserReviewClient?: GithubUserReviewClient;
  triageMemoryRepo?: TriageMemoryRepo;
  prTriageVerdictRepo?: PrTriageVerdictRepo;
  prTriageQueue?: PrTriageQueue;
  documentDownloader?: TriageDocumentDownloader;
  chatPublisher: ChatPublisher;
  clock: Clock;
  logger: Logger;
  resolveTeam(ctx: Context, event: string): Promise<TeamId | null>;
}

function parseAnalyzeCallback(data: string): { repo: RepoFullName; prNumber: number } | null {
  if (!data.startsWith(TRIAGE_ANALYZE_PREFIX)) return null;
  const rest = data.slice(TRIAGE_ANALYZE_PREFIX.length);
  const colonIdx = rest.lastIndexOf(":");
  if (colonIdx <= 0) return null;
  const rawRepo = rest.slice(0, colonIdx);
  const rawPr = rest.slice(colonIdx + 1);
  const prNumber = Number(rawPr);
  if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
  const repo = parseRepoReference(rawRepo);
  if (!repo) return null;
  return { repo, prNumber };
}

export function createTelegramDocumentDownloader(
  api: Bot["api"],
  botToken: string,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
): TriageDocumentDownloader {
  return {
    async downloadText(fileId: string, maxBytes: number): Promise<string> {
      const file = await api.getFile(fileId);
      if (typeof file.file_size === "number" && file.file_size > maxBytes) {
        throw new MemoryLimitExceededError(
          `Uploaded file exceeds ${maxBytes} bytes`,
          file.file_size,
          maxBytes,
        );
      }
      if (!file.file_path) {
        throw new Error("Telegram file path missing");
      }
      const res = await fetchFn(
        `https://api.telegram.org/file/bot${botToken}/${file.file_path}`,
        { signal: AbortSignal.timeout(10_000) },
      );
      if (!res.ok) {
        throw new Error("Telegram file download failed");
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        throw new MemoryLimitExceededError(
          `Uploaded file exceeds ${maxBytes} bytes`,
          buf.byteLength,
          maxBytes,
        );
      }
      return new TextDecoder().decode(buf);
    },
  };
}

export function registerTriageCommands(bot: Bot, deps: TriageCommandDeps): void {
  // --- /ai connect | disconnect | status (DM only) ---
  bot.command("ai", async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    if (!isPrivateChat(ctx)) {
      await ctx.reply("Usa /ai en chat privado para gestionar tu conexión de Workers AI.");
      return;
    }

    const arg = (ctx.match ?? "").trim().toLowerCase();
    if (arg === "connect") {
      if (!deps.userAiOnboarding) {
        await ctx.reply("La conexión de Workers AI no está configurada (falta BOT_PUBLIC_URL).");
        return;
      }
      const memberships = await deps.membershipRepo.findByUser(userId);
      if (memberships.length === 0) {
        await ctx.reply("Primero únete a un equipo con /join antes de conectar Workers AI.");
        return;
      }
      const { url } = await deps.userAiOnboarding.createConnectLink(userId);
      await ctx.reply(
        `Abre este enlace seguro de un solo uso (expira en 10 minutos) para guardar tu Cloudflare Account ID y tu API Token de Workers AI:\n${url}\n\nNunca envíes tus credenciales por Telegram.`,
      );
      deps.logger.log({ event: "ai-connect-link", outcome: "ok" });
      return;
    }

    if (arg === "disconnect") {
      if (deps.userAiOnboarding) {
        await deps.userAiOnboarding.disconnect(userId);
      } else if (deps.userAiConnectionRepo) {
        await deps.userAiConnectionRepo.deleteCredentials(userId);
      }
      await ctx.reply("Tus credenciales de Cloudflare Workers AI fueron eliminadas.");
      deps.logger.log({ event: "ai-disconnect", outcome: "ok" });
      return;
    }

    if (arg === "status" || arg === "") {
      const connected = deps.userAiConnectionRepo
        ? await deps.userAiConnectionRepo.hasConnection(userId)
        : false;
      await ctx.reply(
        connected
          ? "Tu cuenta personal de Cloudflare Workers AI está conectada. Usa /ai disconnect para eliminarla."
          : "No tienes una cuenta de Cloudflare Workers AI conectada. Usa /ai connect para vincularla.",
      );
      return;
    }

    await ctx.reply("Uso: /ai connect | /ai disconnect | /ai status");
  });

  // --- /github connect | confirm <code> | disconnect | status (DM only) ---
  bot.command("github", async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    if (!isPrivateChat(ctx)) {
      await ctx.reply("Usa /github en chat privado para gestionar tu cuenta de GitHub.");
      return;
    }
    if (!deps.userGithubAccounts) {
      await ctx.reply("La conexión OAuth de GitHub no está configurada.");
      return;
    }

    const rawArg = (ctx.match ?? "").trim();
    const [sub, ...rest] = rawArg.split(/\s+/);
    const cmd = (sub ?? "").toLowerCase();

    if (cmd === "connect") {
      const memberships = await deps.membershipRepo.findByUser(userId);
      if (memberships.length === 0) {
        await ctx.reply("Primero únete a un equipo con /join antes de conectar GitHub.");
        return;
      }
      const { url } = await deps.userGithubAccounts.startConnection(userId);
      await ctx.reply(
        `Autoriza tu cuenta de GitHub aquí para firmar tus reviews con tu propio usuario:\n${url}\n\nLuego envía el código de confirmación con /github confirm <código>.`,
      );
      deps.logger.log({ event: "github-oauth-start", outcome: "ok" });
      return;
    }

    if (cmd === "confirm") {
      const code = rest.join("").trim();
      if (!code) {
        await ctx.reply("Uso: /github confirm <código>");
        return;
      }
      try {
        const { githubLogin } = await deps.userGithubAccounts.confirm(userId, code);
        await ctx.reply(`Cuenta de GitHub conectada: @${githubLogin}.`);
        deps.logger.log({ event: "github-oauth-confirm", outcome: "ok" });
      } catch (err) {
        if (err instanceof UserGithubConfirmationError) {
          await ctx.reply("Código inválido o expirado. Vuelve a ejecutar /github connect.");
          deps.logger.log({ event: "github-oauth-confirm", outcome: "refused" });
          return;
        }
        throw err;
      }
      return;
    }

    if (cmd === "disconnect") {
      await deps.userGithubAccounts.disconnect(userId);
      await ctx.reply("Tu conexión OAuth de GitHub fue eliminada.");
      deps.logger.log({ event: "github-oauth-disconnect", outcome: "ok" });
      return;
    }

    if (cmd === "status" || cmd === "") {
      const login = await deps.userGithubAccounts.getConnectedLogin(userId);
      await ctx.reply(
        login
          ? `Cuenta de GitHub conectada: @${login}. Usa /github disconnect para desvincularla.`
          : "No tienes una cuenta de GitHub conectada. Usa /github connect para vincularla.",
      );
      return;
    }

    await ctx.reply("Uso: /github connect | /github confirm <código> | /github disconnect | /github status");
  });

  // --- /memory show | set | append | prefs | clear (DM only) ---
  bot.command("memory", async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    if (!isPrivateChat(ctx)) {
      await ctx.reply("Usa /memory en chat privado para configurar tu memoria y skills de triage.");
      return;
    }
    if (!deps.triageMemoryRepo) {
      await ctx.reply("La memoria de triage no está disponible.");
      return;
    }

    const raw = (ctx.match ?? "").trim();
    const spaceIdx = raw.indexOf(" ");
    const sub = (spaceIdx === -1 ? raw : raw.slice(0, spaceIdx)).toLowerCase();
    const value = spaceIdx === -1 ? "" : raw.slice(spaceIdx + 1).trim();

    if (sub === "" || sub === "show") {
      const mem = await deps.triageMemoryRepo.getUserMemory(userId);
      if (!mem || (!mem.preferences && !mem.criteria && !mem.skillMd)) {
        await ctx.reply(
          "No tienes memoria ni skills guardados.\nUsa /memory set <criterios>, /memory prefs <preferencias>, o envía un archivo .md (máximo 8 KB).",
        );
        return;
      }
      const bytes = totalUserMemoryBytes({
        preferences: mem.preferences,
        criteria: mem.criteria,
        skillMd: mem.skillMd,
      });
      const parts = [
        `Memoria de triage (${bytes}/${USER_TRIAGE_MEMORY_MAX_BYTES} bytes):`,
        mem.preferences ? `\nPreferencias:\n${mem.preferences}` : "",
        mem.criteria ? `\nCriterios:\n${mem.criteria}` : "",
        mem.skillMd ? `\nSkill (.md):\n${mem.skillMd.slice(0, 1500)}${mem.skillMd.length > 1500 ? "…" : ""}` : "",
      ].filter(Boolean);
      await ctx.reply(parts.join("\n"));
      return;
    }

    if (sub === "clear") {
      await deps.triageMemoryRepo.clearUserMemory(userId);
      await ctx.reply("Tu memoria y skills de triage fueron eliminados.");
      return;
    }

    if (sub === "set" || sub === "append" || sub === "prefs") {
      if (!value) {
        await ctx.reply(`Uso: /memory ${sub} <texto>`);
        return;
      }
      const existing = await deps.triageMemoryRepo.getUserMemory(userId);
      const next = {
        preferences: existing?.preferences ?? "",
        criteria: existing?.criteria ?? "",
        skillMd: existing?.skillMd ?? "",
      };
      if (sub === "set") {
        next.criteria = value;
      } else if (sub === "append") {
        next.criteria = next.criteria ? `${next.criteria}\n${value}` : value;
      } else {
        next.preferences = value;
      }

      try {
        const bytes = assertUserMemoryWithinLimit(next);
        await deps.triageMemoryRepo.saveUserMemory(userId, next, deps.clock.now());
        await ctx.reply(`Memoria actualizada (${bytes}/${USER_TRIAGE_MEMORY_MAX_BYTES} bytes).`);
      } catch (err) {
        if (err instanceof MemoryLimitExceededError) {
          await ctx.reply(
            `Se excedió el límite de ${USER_TRIAGE_MEMORY_MAX_BYTES} bytes (${err.actualBytes} bytes). Reduce el texto o usa /memory clear.`,
          );
          return;
        }
        throw err;
      }
      return;
    }

    await ctx.reply("Uso: /memory show | /memory set <texto> | /memory append <texto> | /memory prefs <texto> | /memory clear");
  });

  // --- /triage baseline <text> | paths <owner/repo> <p1,p2> (admin only) ---
  bot.command("triage", async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    if (!deps.triageMemoryRepo) {
      await ctx.reply("La configuración de triage no está disponible.");
      return;
    }

    const teamId = await deps.resolveTeam(ctx, "triage-config-team-resolution");
    if (!teamId) return;

    const member = await deps.memberRepo.findByTelegramUserId(userId);
    const membership = member
      ? await deps.membershipRepo.getByMember(teamId, member.id)
      : null;
    if (!membership || membership.role !== "admin") {
      await ctx.reply("Solo un administrador del equipo puede configurar las reglas de triage.");
      return;
    }

    const raw = (ctx.match ?? "").trim();
    const spaceIdx = raw.indexOf(" ");
    const sub = (spaceIdx === -1 ? raw : raw.slice(0, spaceIdx)).toLowerCase();
    const rest = spaceIdx === -1 ? "" : raw.slice(spaceIdx + 1).trim();

    if (sub === "baseline") {
      if (!rest) {
        const current = await deps.triageMemoryRepo.getTeamBaseline(teamId);
        await ctx.reply(
          current?.criteria
            ? `Criterios base del equipo:\n${current.criteria}`
            : "No hay criterios base configurados. Uso: /triage baseline <texto>",
        );
        return;
      }
      await deps.triageMemoryRepo.saveTeamBaseline(teamId, rest, deps.clock.now());
      await ctx.reply("Criterios base del equipo actualizados.");
      return;
    }

    if (sub === "paths") {
      const parts = rest.split(/\s+/);
      const repoRef = parts[0] ?? "";
      const repo = parseRepoReference(repoRef);
      if (!repo) {
        await ctx.reply("Uso: /triage paths <owner/repo> <ruta1,ruta2,...>");
        return;
      }
      const rawPaths = parts.slice(1).join(" ");
      if (!rawPaths) {
        const current = await deps.triageMemoryRepo.getRepoRules(teamId, repo);
        await ctx.reply(
          current && current.extraSensitivePaths.length > 0
            ? `Rutas sensibles extra para ${repo}: ${current.extraSensitivePaths.join(", ")}`
            : `No hay rutas sensibles extra para ${repo}.`,
        );
        return;
      }
      const paths = normalizeExtraSensitivePaths(rawPaths.split(/[,\s]+/));
      await deps.triageMemoryRepo.saveRepoRules(teamId, repo, paths, deps.clock.now());
      await ctx.reply(
        `Rutas sensibles extra actualizadas para ${repo}: ${paths.join(", ") || "(ninguna)"}`,
      );
      return;
    }

    await ctx.reply("Uso: /triage baseline <texto> | /triage paths <owner/repo> <ruta1,ruta2,...>");
  });

  // --- DM .md skill file upload (capped at 8 KB) ---
  bot.on("message:document", async (ctx, next: NextFunction) => {
    if (!isPrivateChat(ctx)) {
      await next();
      return;
    }
    const doc = ctx.message?.document;
    const userId = ctx.from?.id;
    if (!doc || userId === undefined || !deps.triageMemoryRepo || !deps.documentDownloader) {
      await next();
      return;
    }
    const fileName = (doc.file_name ?? "").toLowerCase();
    if (!fileName.endsWith(".md")) {
      await next();
      return;
    }

    if (typeof doc.file_size === "number" && doc.file_size > USER_TRIAGE_MEMORY_MAX_BYTES) {
      await ctx.reply(
        `El archivo .md supera el límite máximo de ${USER_TRIAGE_MEMORY_MAX_BYTES} bytes.`,
      );
      return;
    }

    try {
      const content = await deps.documentDownloader.downloadText(
        doc.file_id,
        USER_TRIAGE_MEMORY_MAX_BYTES,
      );
      if (utf8ByteLength(content) > USER_TRIAGE_MEMORY_MAX_BYTES) {
        await ctx.reply(
          `El archivo .md supera el límite máximo de ${USER_TRIAGE_MEMORY_MAX_BYTES} bytes.`,
        );
        return;
      }
      const existing = await deps.triageMemoryRepo.getUserMemory(userId);
      const nextMem = {
        preferences: existing?.preferences ?? "",
        criteria: existing?.criteria ?? "",
        skillMd: content,
      };
      const bytes = assertUserMemoryWithinLimit(nextMem);
      await deps.triageMemoryRepo.saveUserMemory(userId, nextMem, deps.clock.now());
      await ctx.reply(
        `Skill .md guardado (${bytes}/${USER_TRIAGE_MEMORY_MAX_BYTES} bytes totales).`,
      );
    } catch (err) {
      if (err instanceof MemoryLimitExceededError) {
        await ctx.reply(
          `El archivo excede el límite de ${USER_TRIAGE_MEMORY_MAX_BYTES} bytes (${err.actualBytes} bytes).`,
        );
        return;
      }
      deps.logger.log({
        event: "memory-skill-upload",
        outcome: "error",
        errorCode: err instanceof Error ? err.name : "UnknownError",
      });
      await ctx.reply("No se pudo procesar el archivo .md. Inténtalo de nuevo.");
    }
  });

  // --- Callback queries: Analizar PR & Verdict actions ---
  bot.on("callback_query:data", async (ctx, next: NextFunction) => {
    const data = ctx.callbackQuery.data;
    const userId = ctx.from?.id;
    const chatId = ctx.callbackQuery.message?.chat.id;
    const messageId = ctx.callbackQuery.message?.message_id;

    if (data.startsWith(TRIAGE_ANALYZE_PREFIX)) {
      if (userId === undefined || chatId === undefined) {
        await ctx.answerCallbackQuery();
        return;
      }
      const target = parseAnalyzeCallback(data);
      if (!target) {
        await ctx.answerCallbackQuery({ text: "Referencia de PR inválida." });
        return;
      }
      if (!deps.prTriageQueue) {
        await ctx.answerCallbackQuery({ text: "El análisis de PRs no está configurado." });
        return;
      }

      // Immediately acknowledge in Telegram before enqueuing.
      await ctx.answerCallbackQuery({ text: "Analizando PR..." });

      // Resolve which of the user's teams owns this linked repo.
      const memberships = await deps.membershipRepo.findByUser(userId);
      let matchedTeamId: TeamId | null = null;
      for (const m of memberships) {
        const link = await deps.repoTopicLinkRepo.get(m.teamId, target.repo);
        if (link) {
          matchedTeamId = m.teamId;
          break;
        }
      }
      if (!matchedTeamId) {
        await deps.chatPublisher.post(
          chatId,
          null,
          `No encontré el repositorio ${target.repo} vinculado a ninguno de tus equipos.`,
        );
        return;
      }

      try {
        await deps.prTriageQueue.enqueue({
          v: 1,
          kind: "pr-triage",
          teamId: matchedTeamId,
          repo: target.repo,
          prNumber: target.prNumber,
          telegramUserId: userId,
          chatId,
        });
        deps.logger.log({
          event: "pr-triage-enqueue",
          teamId: matchedTeamId,
          outcome: "ok",
        });
      } catch (err) {
        if (err instanceof QueueSendFailedError) {
          deps.logger.log({
            event: "pr-triage-enqueue",
            teamId: matchedTeamId,
            outcome: "error",
            errorCode: "QueueSendFailedError",
          });
          await deps.chatPublisher.post(
            chatId,
            null,
            `No pude encolar el análisis de ${target.repo}#${target.prNumber}. Inténtalo de nuevo.`,
          );
          return;
        }
        throw err;
      }
      return;
    }

    if (
      data.startsWith(TRIAGE_APPROVE_PREFIX) ||
      data.startsWith(TRIAGE_REQUEST_CHANGES_PREFIX) ||
      data.startsWith(TRIAGE_EDIT_PREFIX) ||
      data.startsWith(TRIAGE_CANCEL_PREFIX)
    ) {
      if (userId === undefined || chatId === undefined) {
        await ctx.answerCallbackQuery();
        return;
      }
      if (!deps.prTriageVerdictRepo) {
        await ctx.answerCallbackQuery({ text: "Acción no disponible." });
        return;
      }

      if (data.startsWith(TRIAGE_CANCEL_PREFIX)) {
        const verdictId = data.slice(TRIAGE_CANCEL_PREFIX.length);
        const verdict = await deps.prTriageVerdictRepo.findById(verdictId);
        if (verdict && verdict.telegramUserId === userId) {
          await deps.prTriageVerdictRepo.markVoided(verdictId, deps.clock.now());
        }
        await ctx.answerCallbackQuery({ text: "Cancelado." });
        if (messageId !== undefined) {
          await deps.chatPublisher.clearButtons(chatId, messageId).catch(() => {});
        }
        return;
      }

      if (data.startsWith(TRIAGE_EDIT_PREFIX)) {
        const verdictId = data.slice(TRIAGE_EDIT_PREFIX.length);
        const ok = await deps.prTriageVerdictRepo.markPendingEdit(
          verdictId,
          userId,
          true,
          deps.clock.now(),
        );
        if (!ok) {
          await ctx.answerCallbackQuery({ text: "Este veredicto ya expiró o fue invalidado." });
          return;
        }
        await ctx.answerCallbackQuery({ text: "Envía tu comentario editado en este chat." });
        await deps.chatPublisher.post(
          chatId,
          null,
          "Responde en este chat privado con el comentario de review que deseas enviar.",
        );
        return;
      }

      const isApprove = data.startsWith(TRIAGE_APPROVE_PREFIX);
      const verdictId = isApprove
        ? data.slice(TRIAGE_APPROVE_PREFIX.length)
        : data.slice(TRIAGE_REQUEST_CHANGES_PREFIX.length);

      if (!deps.userGithubOAuthRepo || !deps.githubUserReviewClient) {
        await ctx.answerCallbackQuery({ text: "GitHub OAuth no está configurado." });
        return;
      }

      await ctx.answerCallbackQuery({ text: "Enviando review a GitHub..." });

      try {
        const result = await submitPrReview(
          {
            verdictId,
            telegramUserId: userId,
            event: isApprove ? "APPROVE" : "REQUEST_CHANGES",
          },
          {
            verdictRepo: deps.prTriageVerdictRepo,
            userGithubOAuthRepo: deps.userGithubOAuthRepo,
            githubUserReviewClient: deps.githubUserReviewClient,
            clock: deps.clock,
          },
        );
        if (messageId !== undefined) {
          await deps.chatPublisher.clearButtons(chatId, messageId).catch(() => {});
        }
        const actionLabel = result.event === "APPROVE" ? "Aprobación enviada" : "Cambios solicitados";
        await deps.chatPublisher.post(
          chatId,
          null,
          `✅ ${actionLabel} en ${result.repo}#${result.prNumber} (SHA ${result.headSha.slice(0, 7)}) firmado por @${result.githubLogin}.`,
        );
        deps.logger.log({ event: "pr-review-submit", outcome: "ok" });
      } catch (err) {
        if (err instanceof UserGithubNotConnectedError) {
          await deps.chatPublisher.post(
            chatId,
            null,
            "Para enviar reviews firmadas con tu cuenta de GitHub, primero conéctala con /github connect.",
          );
          return;
        }
        if (err instanceof VerdictStaleError) {
          if (messageId !== undefined) {
            await deps.chatPublisher.clearButtons(chatId, messageId).catch(() => {});
          }
          const reasonText =
            err.reason === "sha-mismatch"
              ? "El PR recibió nuevos commits (cambió el head_sha). Vuelve a analizarlo antes de enviar una review."
              : err.reason === "voided"
                ? "Este veredicto fue invalidado por nuevos commits en el PR."
                : err.reason === "submitted"
                  ? "Este veredicto ya fue enviado anteriormente."
                  : "Este veredicto expiró. Vuelve a analizar el PR.";
          await deps.chatPublisher.post(chatId, null, `⚠️ ${reasonText}`);
          return;
        }
        if (err instanceof VerdictNotFoundError || err instanceof UnauthorizedError) {
          await deps.chatPublisher.post(chatId, null, "No encontré un veredicto válido para esta acción.");
          return;
        }
        if (err instanceof GithubUnavailableError) {
          deps.logger.log({
            event: "pr-review-submit",
            outcome: "error",
            errorCode: "GithubUnavailableError",
            reason: err.reason,
          });
          await deps.chatPublisher.post(
            chatId,
            null,
            "GitHub rechazó o no pudo procesar la review. Revisa tu conexión con /github status.",
          );
          return;
        }
        throw err;
      }
      return;
    }

    await next();
  });

  // --- DM text reply handler for editing a drafted `request_changes` comment ---
  bot.on("message:text", async (ctx, next: NextFunction) => {
    if (!isPrivateChat(ctx)) {
      await next();
      return;
    }
    const text = ctx.message?.text;
    const userId = ctx.from?.id;
    const chatId = ctx.chat?.id;
    if (!text || text.startsWith("/") || userId === undefined || chatId === undefined) {
      await next();
      return;
    }
    if (!deps.prTriageVerdictRepo) {
      await next();
      return;
    }

    const pending = await deps.prTriageVerdictRepo.findPendingEditForUser(
      userId,
      deps.clock.now(),
    );
    if (!pending) {
      await next();
      return;
    }

    const sanitized = sanitizeReviewComment(text);
    if (!sanitized) {
      await ctx.reply("El comentario quedó vacío tras limpiar atribución. Envía un comentario válido.");
      return;
    }

    const updated = await deps.prTriageVerdictRepo.updateDraftComment(
      pending.id,
      userId,
      sanitized,
      deps.clock.now(),
    );
    if (!updated) {
      await ctx.reply("Este veredicto ya fue invalidado o expiró.");
      return;
    }

    await deps.chatPublisher.post(
      chatId,
      null,
      `Borrador actualizado para ${pending.repo}#${pending.prNumber} (SHA ${pending.headSha.slice(0, 7)}):\n\n${sanitized}`,
      {
        triageVerdict: {
          verdictId: pending.id,
          verdict: "request_changes",
          edited: true,
        },
      },
    );
  });
}
