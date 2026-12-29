import type { PageFetchFailureKind } from "./errors";
import type { GithubEventAction, GithubEventKind } from "./github";
import type { ExtractedFields } from "./hackathon/extraction";

// Bot-authored Spanish copy for the text the domain composes (neutral "tú"
// form, never usted or voseo). Page values, the LLM prompt, log events and
// codes, and domain exception messages are NOT part of this catalog.

// Same key order as the `ExtractedFields` reply lines: it drives line order in
// `formatAnalysis`.
export const FIELD_LABELS: Readonly<Record<keyof ExtractedFields, string>> = {
  name: "Nombre",
  format: "Formato",
  location: "Ubicación",
  teamSize: "Tamaño del equipo",
  submissionDeadline: "Fecha límite de entrega",
  startDate: "Fecha de inicio",
  endDate: "Fecha de fin",
  resultsDate: "Fecha de resultados",
  prizes: "Premios",
  tracks: "Categorías",
  eligibility: "Requisitos",
};

// Exhaustive: a new fetch failure kind fails `npm run typecheck` until it has
// a phrase.
export const FETCH_FAILURE_PHRASES: Readonly<Record<PageFetchFailureKind, string>> = {
  timeout: "tiempo de espera agotado",
  "too-large": "la página es demasiado grande",
  "http-status": "el sitio respondió con un error",
  "content-type": "el contenido no es una página web",
  redirects: "demasiadas redirecciones",
  network: "error de red",
};

// The only "…y N más" template (`joinLinesWithinLimit` is its sole caller).
export const moreItems = (n: number | string): string => `…y ${n} más`;

export const analysisCopy = {
  slugLabel: "Slug",
  suggestedReposLabel: "Repositorios sugeridos",
  unnamed: "(sin nombre)",
  noDeadline: "sin fecha límite",
  linked: "vinculado",
  notLinked: "no vinculado",
  noAnalyses: "Todavía no se ha analizado ningún hackathon.",
  ack: (host: string) => `Analizando ${host}… el resultado se publicará aquí.`,
  missingAnalysis: "No se encontró el análisis guardado; ejecútalo de nuevo.",
  expired: "El análisis caducó; ejecútalo de nuevo.",
  unsafeUrl: "Solo se pueden analizar páginas públicas http(s).",
  fetchFailed: (phrase: string) =>
    `No se pudo leer esa página (${phrase}). Se conservó el análisis anterior.`,
  tooThin: "La página tiene muy poco texto legible. Se conservó el análisis anterior.",
  quota:
    "Se agotó la cuota compartida de IA de hoy; inténtalo después de las 00:00 UTC. Se conservó el análisis anterior.",
  invalidOutput: "La IA no pudo generar un análisis válido. Se conservó el análisis anterior.",
  notConfigured: "El análisis de hackathons no está configurado.",
  transient: "El análisis falló por un error temporal. Inténtalo de nuevo más tarde.",
  replacedLink: (slug: string) => `Se reemplazó el vínculo anterior del tema (era ${slug}).`,
  movedLink: "Se movió el vínculo de este análisis desde otro tema.",
  pinFailed: "No se pudo fijar el mensaje; se publicó sin fijar.",
  unlinkedTopic: (slug: string) => `Se desvinculó ${slug} de este tema.`,
  unlinkedTopicClosed: (slug: string) =>
    `Se desvinculó ${slug} de este tema y se cerró el tema.`,
};

// hackathon-participation replies composed by the domain. A null link (chat
// ids without a t.me/c form) drops the link and its separator.
const withLink = (prefix: string, link: string | null): string =>
  link === null ? `${prefix}.` : `${prefix}: ${link}`;

export const participationCopy = {
  alreadyHasTopic: (link: string | null): string =>
    link === null ? "Este hackathon ya tiene tema." : `Este hackathon ya tiene tema: ${link}`,
  confirmed: (name: string, link: string | null): string =>
    link === null ? `✅ Participamos en ${name}` : `✅ Participamos en ${name} → ${link}`,
  postFailed: (slug: string, link: string | null): string =>
    withLink(
      `Se creó el tema y se vinculó ${slug}, pero no se pudo publicar el análisis. Ejecuta /hackathon ${slug} dentro del tema`,
      link,
    ),
  linkFailed: (slug: string, link: string | null): string =>
    withLink(
      `Se creó el tema, pero no se pudo vincular ${slug}. Ejecuta /hackathon ${slug} dentro del tema`,
      link,
    ),
};

// One header phrase per kind:action pair; the type makes a missing pair a
// compile error. The mapper never produces `issues:merged` or
// `issues:review_requested`, but the domain type allows them, so they carry
// safe placeholder phrases instead of falling back to raw codes.
export const GITHUB_ALERT_HEADERS: Readonly<
  Record<`${GithubEventKind}:${GithubEventAction}`, string>
> = {
  "pull_request:opened": "PR abierto",
  "pull_request:closed": "PR cerrado",
  "pull_request:merged": "PR fusionado",
  "pull_request:review_requested": "Revisión solicitada",
  "pull_request:synchronize": "PR actualizado",
  "pull_request:reopened": "PR reabierto",
  "pull_request:converted_to_draft": "PR pasado a borrador",
  "pull_request:ready_for_review": "PR listo para revisión",
  "pull_request:review_request_removed": "Solicitud de revisión retirada",
  "pull_request:submitted": "Revisión enviada",
  "issues:opened": "Issue abierto",
  "issues:closed": "Issue cerrado",
  "issues:merged": "Issue fusionado",
  "issues:review_requested": "Revisión solicitada",
  "issues:synchronize": "Issue actualizado",
  "issues:reopened": "Issue reabierto",
  "issues:converted_to_draft": "Issue pasado a borrador",
  "issues:ready_for_review": "Issue listo para revisión",
  "issues:review_request_removed": "Solicitud de revisión retirada",
  "issues:submitted": "Revisión enviada",
  "pull_request_review:opened": "Revisión abierta",
  "pull_request_review:closed": "Revisión cerrada",
  "pull_request_review:merged": "Revisión fusionada",
  "pull_request_review:review_requested": "Revisión solicitada",
  "pull_request_review:synchronize": "Revisión actualizada",
  "pull_request_review:reopened": "Revisión reabierta",
  "pull_request_review:converted_to_draft": "Revisión pasada a borrador",
  "pull_request_review:ready_for_review": "Revisión lista",
  "pull_request_review:review_request_removed": "Solicitud de revisión retirada",
  "pull_request_review:submitted": "Revisión enviada",
};

export const githubCopy = {
  reviewerLabel: "Revisor:",
  byLabel: "Por:",
};

export const reviewNotificationCopy = {
  immediate: (repo: string, prNumber: number, title: string, url: string) =>
    `👀 Revisión solicitada en ${repo} #${prNumber}: ${title}\n${url}`,
  staleReminder: (
    repo: string,
    prNumber: number,
    title: string,
    url: string,
    hoursOpen: number,
  ) =>
    `⏰ Recordatorio: tienes una revisión pendiente hace ${hoursOpen}h en ${repo} #${prNumber}: ${title}\n${url}`,
};

// First line of a ClickUp notice, by kind of change. `assigned` must end with
// the assignee: the mention is placed on the last characters of the line.
export const TRACKER_NOTICE_HEADERS = {
  created: "🆕 Nueva tarea",
  assigned: "👤 Tarea asignada",
  commented: "💬 Nuevo comentario",
  review: "👀 Tarea en revisión",
  completed: "✅ Tarea completada",
};

// What introduces each line of a notice.
export const TRACKER_NOTICE_LABELS = {
  task: "📌",
  location: "📁",
  actor: "👤 De:",
  recipients: "➡️ Para:",
  link: "🔗",
};

export function formatShortDate(timestampMs: number): string {
  const d = new Date(timestampMs);
  const day = String(d.getUTCDate()).padStart(2, "0");
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${day}/${month}`;
}

export function formatFeedbackDateSpan(startDate: number | null, endDate: number | null): string {
  if (startDate === null || endDate === null) return "";
  const startStr = formatShortDate(startDate);
  const endStr = formatShortDate(endDate);
  if (startStr === endStr) {
    return `del ${startStr}`;
  }
  return `entre el ${startStr} y el ${endStr}`;
}

export const feedbackCopy = {
  recorded: (repo?: string | null): string =>
    repo ? `✅ Nota guardada en el buzón para ${repo}.` : "✅ Nota guardada en el buzón.",
  empty: "No hay observaciones pendientes en el buzón.",
  noSynthesis: "No hay observaciones pendientes para resumir.",
  archived: (count: number): string =>
    count === 1 ? "1 observación archivada." : `${count} observaciones archivadas.`,
  noteNotFound: (ref: string): string =>
    `No encontré una sola nota pendiente con el id ${ref.slice(0, 36)}. No archivé nada.`,
  voiceFailed:
    "No pude entender el mensaje de voz. Por favor intenta de nuevo o escribe tu mensaje.",
  summaryHeader: (count: number, dateSpan: string, repo?: string | null): string => {
    const countPart = count === 1 ? "1 observación" : `${count} observaciones`;
    const repoPart = repo ? ` para ${repo}` : "";
    const spanPart = dateSpan ? ` ${dateSpan}` : "";
    return `📋 Resumen de ${countPart}${repoPart}${spanPart}:`;
  },
  noteLine: (id: string, dateStr: string, text: string, repo?: string | null, isVoice = false): string => {
    const prefix = isVoice ? "🎙️ " : "";
    const repoPart = repo ? `[${repo}] ` : "";
    return `• (${id.slice(0, 6)}) ${prefix}${repoPart}${dateStr}: ${text}`;
  },
};

export const taskCreatedReply = (name: string, url: string): string => `Creé la tarea «${name}»: ${url}`;

export const triageCopy = {
  reasonDraft: "- El PR está en borrador.",
  reasonCiFailing: "- Los checks de CI están fallando.",
  reasonCiUnavailable: "- No se pudo verificar el estado de CI desde GitHub.",
  reasonFilesTruncated: "- La lista de archivos modificados superó el límite verificable.",
  reasonLinesExceeded: (totalLines: number | string, maxLines: number | string) =>
    `- Supera el límite de ${maxLines} líneas modificadas (${totalLines} líneas).`,
  reasonSensitivePath: (pattern: string, path: string) =>
    `- Toca ruta sensible (${pattern}): ${path}`,
  reviewLocallyHeader: (repo: string, prNumber: number | string) =>
    `🔍 Revisar localmente: ${repo}#${prNumber}`,
  preFilterIntro: "Pre-filtro determinista activado (sin llamada a IA):",
  verdictApproveHeader: (repo: string, prNumber: number | string) =>
    `✅ Sugerencia: Aprobar ${repo}#${prNumber}`,
  verdictRequestChangesHeader: (repo: string, prNumber: number | string) =>
    `✏️ Sugerencia: Solicitar cambios en ${repo}#${prNumber}`,
  verdictReviewLocallyHeader: (repo: string, prNumber: number | string) =>
    `🔍 Sugerencia: Revisar localmente ${repo}#${prNumber}`,
  shaLine: (shortSha: string) => `SHA: ${shortSha}`,
  summaryLabel: "Resumen:",
  draftedCommentLabel: "Borrador de comentario:",
  diffTruncatedWarning:
    "⚠️ Aviso: parte del diff fue truncada u omitida por tamaño; revisa los detalles completos en GitHub antes de decidir.",
  githubReadFailed: (repo: string, prNumber: number | string) =>
    `No pude leer el PR ${repo}#${prNumber} desde GitHub. Inténtalo de nuevo más tarde.`,
  prNotOpen: (repo: string, prNumber: number | string, url: string) =>
    `El PR ${repo}#${prNumber} ya no está abierto.\n${url}`,
  aiNotConnected: (repo: string, prNumber: number | string) =>
    `Para revisar ${repo}#${prNumber} con IA necesitas conectar tu propia cuenta de Cloudflare Workers AI.\nUsa /ai connect en este chat privado para vincular tus credenciales.`,
  aiQuotaExhausted: (repo: string, prNumber: number | string, url: string) =>
    `Tu cuota de Cloudflare Workers AI se agotó para ${repo}#${prNumber}. Revísalo directamente:\n${url}`,
  aiAuthFailed:
    "Tus credenciales de Cloudflare Workers AI fueron rechazadas. Vuelve a vincularlas con /ai connect o desconéctalas con /ai disconnect.",
  invalidOutput: (repo: string, prNumber: number | string, url: string) =>
    `No pude generar un veredicto válido para ${repo}#${prNumber}. Revísalo directamente:\n${url}`,
};
