import { analysisCopy } from "../../domain/copy";
import type { Role } from "../../domain/entities";

// Bot-authored Spanish copy for Telegram command replies (neutral "tú" form).
// Imports the domain catalog, never the other way round. PR1 seeds the shared
// and hackathon entries; later PRs extend it.
export const commonCopy = {
  notMember: "No eres miembro de este equipo.",
  noTeamForChat:
    "No hay ningún equipo registrado en este chat. Pide a un administrador que ejecute /setup.",
  membershipCheckFailed: (cmd: string) =>
    `No se pudo verificar tu pertenencia al equipo. Vuelve a intentar /${cmd}.`,
  linkedHere: (name: string) => `Se vinculó ${name} a este tema.`,
};

// Label of the participation button attached to the General analysis post.
export const participateButton = "✅ Participamos";

export const hackathonCopy = {
  usage: "Uso: /hackathon <url o slug>",
  groupOnly: "Ejecuta este comando dentro del chat grupal de tu equipo.",
  adminOnly: "Solo un administrador del equipo puede analizar o vincular un hackathon.",
  noAnalysis: "No hay ningún análisis con ese slug. Consulta /hackathons.",
  unsafeUrl: analysisCopy.unsafeUrl,
  urlTooLong: (max: number | string) => `Esa URL es demasiado larga (máximo ${max} caracteres).`,
  dailyCap:
    "Límite diario alcanzado (5 análisis nuevos por día UTC). Volver a mostrar un slug no cuenta.",
  busy: "Ya hay un análisis en curso para este equipo. Espera su resultado.",
  queueSendFailed:
    "No se pudo iniciar el análisis; inténtalo de nuevo en un minuto. No se contó en el límite diario.",
  notConfigured: analysisCopy.notConfigured,
  publishFailed: "No se pudo publicar en este chat ahora mismo. Inténtalo de nuevo en un minuto.",
  unlinkTopicUsage: "Ejecuta /unlinkhackathon dentro del tema vinculado al hackathon.",
  unlinkTopicAdminOnly:
    "Solo un administrador del equipo puede desvincular un hackathon del tema.",
  noTopicLink: "Este tema no tiene un hackathon vinculado.",
};

// Roles are exposed to users only through this exhaustive map, so a new Role
// fails typecheck until it has a Spanish label.
export const ROLE_LABELS: Readonly<Record<Role, string>> = {
  admin: "administrador",
  member: "miembro",
};

export const teamResolutionCopy = {
  joinFirst: "Primero únete a un equipo ejecutando /join en su grupo.",
  choose: "Elige a qué equipo se aplica este comando.",
  teamButton: (id: string) => `Equipo ${id}`,
};

export const setupCopy = {
  privateChat:
    "Ejecuta /setup dentro del grupo que quieres registrar como equipo, no en un chat privado.",
  anonymousAdmin:
    'Estás publicando como administrador anónimo, así que no se puede verificar tu condición de administrador. Desactiva "Permanecer anónimo" en tus permisos de administrador y vuelve a ejecutar /setup.',
  alreadyExists: "Ya hay un equipo registrado en este chat.",
  adminCheckFailed: "No se pudo verificar tu condición de administrador. Inténtalo de nuevo.",
  notGroupAdmin: "Solo un administrador del grupo de Telegram puede ejecutar /setup.",
  created: "Equipo creado. Eres el primer administrador.",
};

export const joinCopy = {
  alreadyMember: "Ya eres miembro de este equipo.",
  joined: "Te uniste al equipo.",
};

export const dataChannelCopy = {
  topicRequired:
    "Ejecuta /datachannel dentro del tema que quieres usar como canal de datos del equipo.",
  adminOnly: "Solo un administrador del equipo puede asignar el canal de datos.",
  bound: "Este tema es ahora el canal de datos del equipo.",
};

export const profileCopy = {
  unreadable: "ilegible",
  memberHeader: (id: string, identity: string, role: string) =>
    `Miembro ${id}${identity} — rol: ${role}`,
  noFields: "No hay campos de perfil configurados.",
  teamHeader: (id: string) => `Equipo ${id}`,
  noMatch: "No se encontró ningún miembro que coincida.",
  dataChannelOnly: "Los datos de los miembros solo están disponibles en el canal de datos del equipo.",
  setUsage: "Uso: /profile set <full_name|emails|social_links|github_username> <valor>",
  ownOnly: "Solo puedes editar tu propio perfil.",
  updated: (teamId: string) => `Perfil actualizado para el equipo ${teamId}.`,
  usage: "Uso: /profile show [membership-id] o /profile set <campo> <valor>",
};

export const roleCopy = {
  usage: (cmd: string) => `Uso: /${cmd} <membership-id>`,
  adminOnly: "Solo un administrador del equipo puede cambiar roles.",
  notFound: "No se encontró al miembro en este equipo.",
  lastAdmin: "No se puede degradar al último administrador del equipo.",
  changed: (role: Role, teamId: string) =>
    `Rol del miembro cambiado a ${ROLE_LABELS[role]} para el equipo ${teamId}.`,
};

export const repoCopy = {
  topicRequired: {
    link: "Ejecuta /linkrepo dentro del tema al que quieres vincular el repositorio.",
    unlink: "Ejecuta /unlinkrepo dentro del tema del que quieres desvincular el repositorio.",
  } as Readonly<Record<"link" | "unlink", string>>,
  usage: (cmd: string) => `Uso: /${cmd} <owner/repo o URL del repositorio de GitHub>`,
  linkAdminOnly: "Solo un administrador del equipo puede vincular un repositorio.",
  orgNotClaimed: "La organización de este repositorio no está reclamada por tu equipo.",
  moved: (repo: string, from: number | string, to: number | string) =>
    `Se movió ${repo} del tema ${from} al tema ${to}. El tema ${from} ya no recibirá alertas de este repositorio.`,
  unlinkAdminOnly: "Solo un administrador del equipo puede desvincular un repositorio.",
  unlinked: (repo: string) => `Se desvinculó ${repo} de este tema.`,
  notLinked: (repo: string) => `${repo} no estaba vinculado a ningún tema.`,
  none: "Todavía no hay repositorios vinculados.",
  line: (repo: string, threadId: number | string) => `${repo} -> tema ${threadId}`,
};

export const pickerCopy = {
  unavailableAlert: "Ese equipo no está disponible para ti.",
  notMember: "No eres miembro de ese equipo.",
  selected: "Equipo seleccionado. Vuelve a ejecutar tu comando para continuar.",
};

// hackathon-participation adapter replies (design.md "Copy Table").
export const participateCopy = {
  adminOnly: "Solo un administrador del equipo puede confirmar la participación.",
  joinUsage: "Uso: /hackathon join <slug>",
  noAnalysis: (slug: string) => `No se encontró ningún análisis con el slug ${slug}.`,
  noRights:
    "No puedo crear temas: concede al bot el permiso «Administrar temas» y vuelve a intentarlo.",
  notForum:
    "Este grupo no tiene los temas activados. Actívalos en la configuración del grupo y vuelve a intentarlo.",
  createFailed: "Telegram rechazó la creación del tema. Inténtalo de nuevo en un minuto.",
  createUncertain:
    "No se pudo confirmar si se creó el tema. Revisa la lista de temas antes de volver a intentarlo.",
};

// natural-language-text replies (design.md "Copy Table").
export const nlCopy = {
  help:
    "Podés hablarme en el grupo @mencionándome o respondiendo a un mensaje mío (en el chat general o en un tema). Pedime «ayuda» para ver este texto. Los comandos con / siguen funcionando (por ejemplo /hackathons). Para ClickUp: /clickup, /mytasks y /task; un administrador activa avisos en un tema con /clickup_notify. Para pendientes y resumen diario: /pending y /digest.",
  unknown:
    "No te entendí. Pedime «ayuda» para ver cómo hablarme, o usá un comando con /.",
  notConfigured:
    "El lenguaje natural no está configurado todavía. Usá los comandos con /.",
  classifyFailed:
    "No pude interpretar eso ahora. Probá de nuevo en un momento, o usá un comando con /.",
  quota:
    "Llegamos al límite diario de mensajes en lenguaje natural para este equipo. Mañana se reinicia (UTC), o usá un comando con /.",
  mutateDeferred:
    "Esa acción todavía necesita confirmación (próximamente). Por ahora usá el comando con / correspondiente.",
  clarifySlug: "¿De qué hackathon? Decime el slug (o mirá /hackathons).",
  clarifyTopic:
    "Esa consulta aplica dentro de un tema con un hackathon vinculado. Entrá al tema y pedímelo de nuevo.",
  noTopicAnalysis:
    "Este tema no tiene un hackathon vinculado. Pedí la lista con «hackathons» o usá /hackathons.",
  hackathonNotLinked: (slug: string) =>
    `«${slug}» no está vinculado a ningún tema. Pedí la lista con «hackathons».`,
  unlinkWrongTopic: (slug: string) =>
    `Este tema no tiene un hackathon vinculado. El vinculado ahora es «${slug}»: andá a ese tema y pedí desvincular, o pedime «desvincula ${slug}».`,
  unlinkWrongTopicMany: (slugs: string) =>
    `Este tema no tiene un hackathon vinculado. Los vinculados son: ${slugs}. Andá a ese tema o pedime desvincular con el nombre.`,
  pickUnlink: "¿Cuál desvinculo? Elegí una opción:",
  noLinkedMatch: (query: string) =>
    `No encontré un hackathon vinculado que coincida con «${query}». Pedí la lista con «hackathons».`,
  noAnalysis: hackathonCopy.noAnalysis,
  dataChannelOnly: profileCopy.dataChannelOnly,
};

export const nlConfirmButtons = {
  confirm: "Confirmar",
  cancel: "Cancelar",
};

export const nlConfirmCopy = {
  hint: "También podés responder sí o cancelar a este mensaje.",
  cancelled: "Listo, cancelé la acción.",
  busy: "Esa confirmación ya se usó o expiró.",
  wrongActor: "Solo quien pidió la acción puede confirmarla.",
  executeFailed: "No pude completar la acción. Probá de nuevo en un momento.",
  lexiconHint: "Respondé sí o cancelar, o usá el botón.",
  profileDataChannelOnly:
    "Pedí el cambio de perfil en el canal de datos del equipo (no acá).",
  clarifyMembership: "¿A qué miembro? Respondé citando su mensaje o pasando el id de membresía.",
  clarifyRepo: "¿Qué repositorio? Pasame owner/repo.",
  clarifyUrl: "¿Qué URL del hackathon querés analizar?",
  clarifyThread: "Esa acción necesita correrse dentro del tema correspondiente.",
  confirmPrompt: (summary: string) =>
    `¿Confirmás ${summary}?\nTambién podés responder sí o cancelar a este mensaje.`,
  summaries: {
    setup_team: "registrar este grupo como equipo",
    join_team: "unirte a este equipo",
    bind_data_channel: "usar este tema como canal de datos",
    set_profile_field: (field: string) => `actualizar tu campo de perfil «${field}»`,
    promote_member: (id: string) => `promover a ${id} a administrador`,
    demote_member: (id: string) => `dejar a ${id} como miembro`,
    link_repo: (repo: string) => `vincular ${repo} a este tema`,
    unlink_repo: (repo: string) => `desvincular ${repo}`,
    link_hackathon_topic: (slug: string) => `vincular el hackathon ${slug} a este tema`,
    unlink_hackathon_topic: (slug: string) => `desvincular el hackathon ${slug} de este tema`,
    request_hackathon_analysis: "lanzar un análisis nuevo de hackathon",
    participate_hackathon: (slug: string) => `participar en ${slug}`,
    create_task: (title: string, list: string) => `crear la tarea «${title}» en la lista «${list}»`,
    archive_feedback: (count: number, repo?: string) =>
      `archivar ${count === 1 ? "1 observación pendiente" : `${count} observaciones pendientes`}${repo ? ` de ${repo}` : ""}`,
  },
};

export const clickupCopy = {
  notConfigured: "ClickUp no está configurado.",
  continuePrivate: "Continúa en un chat privado conmigo.",
  connectLink: (url: string) =>
    `Abre este enlace para conectar tu cuenta de ClickUp (dura 10 minutos y sirve una vez):\n${url}\nDespués envíame aquí el código que te muestre la página.`,
  connected: "Tu cuenta de ClickUp quedó conectada.",
  alreadyConnected: (username: string) =>
    `Ya estás conectado a ClickUp como ${username}. Usa /clickup_disconnect para desconectarte.`,
  disconnected: "Desconecté tu cuenta de ClickUp. Usa /clickup para volver a conectarla.",
  badCode:
    "Ese código es incorrecto o ya venció. Tu cuenta no quedó conectada; usa /clickup para pedir un enlace nuevo.",
  connectFirst: "Primero conecta tu cuenta: abre un chat privado conmigo y envía /clickup.",
  rateLimited: "ClickUp está limitando las solicitudes. Inténtalo en un minuto.",
  unavailable: "No pude comunicarme con ClickUp. Inténtalo más tarde.",
  sentPrivately: "Te lo envié por privado.",
  openPrivateFirst: "Primero abre un chat privado conmigo y envía /start; después pídemelo de nuevo.",
  tasksHeader: "Tus tareas abiertas:",
  noTasks: "No tienes tareas abiertas asignadas.",
  taskLine: (name: string, status: string | null, due: string | null, url: string) =>
    `• ${name}${status ? ` [${status}]` : ""}${due ? ` (vence ${due})` : ""}\n  ${url}`,
  moreInClickUp: "Hay más tareas en ClickUp.",
  chooseWorkspace: (workspaces: string[]) =>
    `Hay varios espacios de trabajo. Un administrador debe elegir uno en privado con /clickup_workspace <nombre o id>:\n${workspaces.join("\n")}`,
  workspaces: (workspaces: string[]) =>
    `Espacios de trabajo:\n${workspaces.join("\n")}\nElige uno con /clickup_workspace <nombre o id>.`,
  workspaceSet: (name: string) => `El equipo usará el espacio de trabajo ${name}.`,
  workspaceNotFound: "No encontré ese espacio de trabajo.",
  workspaceUnavailable:
    "Tu cuenta de ClickUp no tiene acceso al espacio de trabajo del equipo.",
  noWorkspace: "Tu cuenta de ClickUp no tiene ningún espacio de trabajo.",
  adminOnly: "Solo un administrador del equipo puede configurar ClickUp.",
  writeUncertain:
    "ClickUp no respondió y no sé si la tarea se creó. Revisa ClickUp antes de volver a pedirla.",
  noDefaultList:
    "El equipo no tiene una lista para tareas nuevas. Un administrador puede elegirla en privado con /clickup_list.",
  taskUsage: "Uso: /task <título o id de una nota del buzón>",
  noteNotFound: "No encontré esa nota en el buzón.",
  lists: (lists: string) => `Listas disponibles:\n${lists}\nElige una con /clickup_list <nombre o id>.`,
  listSet: (name: string) => `Las tareas nuevas irán a la lista ${name}.`,
  listNotFound: "No encontré una sola lista con ese nombre; usa su id.",
  noLists: "No hay listas en el espacio de trabajo.",
  confirmPrivate: (summary: string) => `¿Confirmas ${summary}?`,
  notifyTopic: "Ejecuta este comando dentro de un tema del grupo.",
  // What the whole topic is told: who did it, never what is followed.
  announceOn: (who: string) => `🔔 ${who} activó los avisos de ClickUp en este tema.`,
  announceChanged: (who: string) => `🔔 ${who} cambió los avisos de ClickUp en este tema.`,
  announceOff: (who: string) => `🔕 ${who} apagó los avisos de ClickUp.`,
  notifyOnPrivate:
    "Listo. El grupo verá los nombres de las tareas, las listas y las personas aunque alguien no tenga acceso en ClickUp; se leen con tu conexión. Los avisos no incluyen el texto de los comentarios. Para apagarlos usa /clickup_notify_off.",
  noChanges: "Listo. No cambió nada.",
  menuExpired: "Ese menú venció. Envía /clickup_notify de nuevo.",
  menuUnavailable:
    "No pude mostrarte el menú. Comprueba que el bot sea administrador del grupo y vuelve a intentarlo.",
  menu: (page: string | number, pages: string | number) =>
    `Elige qué anunciar en este tema. Toca para marcar o desmarcar, elige los tipos de aviso y pulsa Listo: nada cambia hasta entonces.\nPágina ${page} de ${pages}.`,
  folderMenu: (folder: string) =>
    `Carpeta ${folder}. Marca toda la carpeta (incluye las listas nuevas) y desmarca las que no quieras, o marca listas sueltas.`,
  eventsMenu: "¿Qué quieres que avise?",
  wholeFolder: "Toda la carpeta",
  eventLabels: {
    created: "Tareas creadas",
    assigned: "Asignaciones",
    commented: "Comentarios",
    review: "En revisión",
    completed: "Completadas",
  },
  eventsButton: "Tipos de aviso",
  doneButton: "✅ Listo",
  backButton: "‹ Volver",
  previousPage: "Anterior",
  nextPage: "Siguiente",
  nothingSelected: "Marca al menos una carpeta o una lista.",
  noEventSelected: "Marca al menos un tipo de aviso.",
  notifyFailed: "No pude activar los avisos. Inténtalo de nuevo más tarde.",
  notifyRoleRequired:
    "No pude activar los avisos. Debes ser propietario o administrador del espacio de trabajo en ClickUp.",
  notifyEndpointRefused:
    "No pude activar los avisos: el servidor de ClickUp no tiene autorizada la dirección de este bot. Quien administra ese servidor debe agregarla en MCP_WEBHOOK_ENDPOINTS.",
  notifyOff: "Los avisos de ClickUp quedaron desactivados.",
  notifyOffKept:
    "Desactivé los avisos, pero no pude borrar el webhook en ClickUp. Quien los activó puede borrarlo allí.",
  notifyAlreadyOff: "Los avisos de ClickUp ya estaban desactivados.",
};

// The callback page of the ClickUp login.
export const clickupPageCopy = {
  title: "Código de confirmación",
  sendCode: "Envía este código al bot, en tu chat privado, en los próximos 10 minutos:",
  failedTitle: "No se pudo conectar",
  failed: "El enlace ya se usó o venció. Vuelve al bot y envía /clickup.",
};

export const pendingCopy = {
  header: "Tus pendientes:",
  digestHeader: "Resumen diario de tus pendientes:",
  clickUpSection: "ClickUp:",
  githubIssuesSection: "GitHub — Issues asignados:",
  githubReviewsSection: "GitHub — Revisiones de PR pendientes:",
  githubItemLine: (repo: string, num: number | string, title: string, url: string) =>
    `• ${repo}#${num}: ${title}\n  ${url}`,
  clickUpNotConnected: "ClickUp: sin conectar (usa /clickup en privado).",
  clickUpUnavailable: "ClickUp: no disponible en este momento.",
  clickUpRateLimited: "ClickUp: límite temporal alcanzado, inténtalo en un minuto.",
  githubNoUsername: "GitHub: configura tu usuario con /profile set github_username <usuario>.",
  githubNoRepos: "GitHub: todavía no hay repositorios vinculados.",
  githubUnavailable: "GitHub: no disponible en este momento.",
  moreInGithub: "Hay más elementos en GitHub.",
  nothingPending: "No tienes pendientes abiertos en ClickUp ni en GitHub.",
  noneConfigured: "Ni ClickUp ni GitHub están configurados todavía.",
};

export const digestCopy = {
  optedOut: "Desactivé tu resumen diario por mensaje privado. Usa /digest on para reactivarlo.",
  optedIn: "Activé tu resumen diario por mensaje privado. Usa /digest off para desactivarlo.",
  scheduleSet: (hourUtc: number | string) =>
    `Resumen diario del equipo programado para las ${String(hourUtc).padStart(2, "0")}:00 UTC.`,
  scheduleOff: "Desactivé el resumen diario para este equipo.",
  adminOnly: "Solo un administrador del equipo puede cambiar el horario del resumen diario.",
  invalidSchedule:
    "Horario inválido. Usa una hora UTC entera entre 0 y 23 (por ejemplo: /digest schedule 09:00) o /digest schedule off.",
  status: (userEnabled: boolean, teamSchedule: string) =>
    `Tu resumen diario: ${userEnabled ? "activado" : "desactivado"}.\nHorario del equipo: ${teamSchedule}.\nUsa /digest on o /digest off para cambiar tu preferencia.`,
  teamScheduleEnabled: (hourUtc: number | string) =>
    `todos los días a las ${String(hourUtc).padStart(2, "0")}:00 UTC`,
  teamScheduleDisabled: "desactivado (un administrador puede activarlo con /digest schedule <hora UTC>)",
  usage: "Uso: /digest [on|off] o (admin) /digest schedule <HH:00|off>",
  notConfigured: "El resumen diario no está disponible.",
};
