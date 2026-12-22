// The page the browser lands on after authorizing. Its text is ours; nothing
// from the request is written into it.

import { clickupPageCopy } from "../telegram/copy";

const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export function clickupCallbackPage(result: { code: string } | null): Response {
  const [title, body] = result
    ? [clickupPageCopy.title, `<p>${clickupPageCopy.sendCode}</p><p><strong>${result.code}</strong></p>`]
    : [clickupPageCopy.failedTitle, `<p>${clickupPageCopy.failed}</p>`];
  return new Response(
    `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><h1>${title}</h1>${body}</html>`,
    { status: result ? 200 : 400, headers: HEADERS },
  );
}
