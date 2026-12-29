// Callback page after GitHub OAuth authorization. Nothing from the request
// is echoed back; only the bot-generated one-time confirmation code is shown.

const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export function githubCallbackPage(result: { code: string } | null): Response {
  const [title, body] = result
    ? [
        "GitHub conectado",
        `<p>Envía este código en el chat privado con el bot para completar la conexión:</p><p><strong>/github confirm ${result.code}</strong></p>`,
      ]
    : [
        "No se pudo conectar GitHub",
        "<p>El enlace expiró o ya fue utilizado. Vuelve a ejecutar /github connect en el chat privado.</p>",
      ];
  return new Response(
    `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><h1>${title}</h1>${body}</html>`,
    { status: result ? 200 : 400, headers: HEADERS },
  );
}
