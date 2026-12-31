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
  "issues:opened": "Issue abierto",
  "issues:closed": "Issue cerrado",
  "issues:merged": "Issue fusionado",
  "issues:review_requested": "Revisión solicitada",
};

export const githubCopy = {
  reviewerLabel: "Revisor:",
  byLabel: "Por:",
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

const EXCERPT_MAX = 100;

function excerpt(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= EXCERPT_MAX ? line : `${line.slice(0, EXCERPT_MAX - 1)}…`;
}

export const feedbackCopy = {
  // The id lets a reply to this message refer to the note. note-selection.ts
  // reads it back from here and from the list lines below.
  recorded: (id: string, repo?: string | null): string =>
    `✅ Nota guardada en el buzón${repo ? ` para ${repo}` : ""} (${id.slice(0, 6)}).`,
  empty: "No hay observaciones pendientes en el buzón.",
  noSynthesis: "No hay observaciones pendientes para resumir.",
  archived: (count: number): string =>
    count === 1 ? "1 observación archivada." : `${count} observaciones archivadas.`,
  noteNotFound: (ref: string): string =>
    `No encontré una sola nota pendiente con el id ${ref.slice(0, 36)}. No archivé nada.`,
  whichNote:
    "¿Qué nota archivo? Responde al mensaje de la nota, dime de qué trata o pásame su id. Para archivar todas, di «archiva todas las notas».",
  noNoteAbout: (query: string): string => `No encontré ninguna nota pendiente sobre «${excerpt(query)}».`,
  archiveOne: (text: string): string => `archivar la nota «${excerpt(text)}»`,
  severalNotes: (notes: Array<{ id: string; rawText: string }>): string =>
    [
      "Encontré varias notas. Responde a este mensaje diciendo cuál, por ejemplo «archiva la primera»:",
      ...notes.slice(0, 10).map((n) => `• (${n.id.slice(0, 6)}) ${excerpt(n.rawText)}`),
      ...(notes.length > 10 ? [`…y ${notes.length - 10} más.`] : []),
    ].join("\n"),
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
