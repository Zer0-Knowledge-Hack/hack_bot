// Callback page after GitHub OAuth authorization. Nothing from the request
// is echoed back; only the bot-generated one-time confirmation code is shown.

import { githubCallbackPageCopy } from "../telegram/copy";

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
        githubCallbackPageCopy.connectedTitle,
        `<p>${githubCallbackPageCopy.sendCode}</p><p><strong>/github confirm ${result.code}</strong></p>`,
      ]
    : [
        githubCallbackPageCopy.failedTitle,
        `<p>${githubCallbackPageCopy.failedBody}</p>`,
      ];
  return new Response(
    `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><h1>${title}</h1>${body}</html>`,
    { status: result ? 200 : 400, headers: HEADERS },
  );
}
