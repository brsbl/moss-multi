// The Moss page: the pinned shell with a fresh nonce, the page key, and a strict content policy. Scripts come only from
// the pinned build; calls and sockets go only to bb's own address; HTML blocks run in the sandboxed frame document.
import { randomBytes } from 'node:crypto';
import { PAGE_KEY_META, PUBLIC_ORIGIN_ATTR } from './constants.ts';

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * `files` is the pinned build's own address (…/moss-next/http/mc/): scripts and workers come only from there, with this
 * load's nonce, never from anything else bb's address serves (another plugin, a file endpoint).
 */
export function pagePolicy(nonce: string, files: string): string {
  return [
    "default-src 'self'",
    `script-src ${files} 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: https:",
    "font-src 'self' data:",
    "connect-src 'self'",
    // HTML blocks load the frame document from here; website previews and the in-app browser frame https pages.
    "frame-src 'self' blob: data: https:",
    `worker-src ${files} blob:`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; ');
}

const HARDENED = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'cache-control': 'no-store' };

export function appPage(shell: string, pageKey: string, site: string, files: string): Response {
  const nonce = randomBytes(18).toString('base64');
  const built = /nonce="([^"]+)"/.exec(shell)?.[1];
  let html = built ? shell.split(built).join(nonce) : shell;
  html = html.replace('<html', `<html ${PUBLIC_ORIGIN_ATTR}="${escape(site)}"`);
  html = html.replace(/<head[^>]*>/, (head) => `${head}<meta name="${PAGE_KEY_META}" content="${pageKey}">`);
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': pagePolicy(nonce, files), ...HARDENED } });
}

/** A page with words and no script, for when Moss can't open here. */
export function notice(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title><style>body{font:14px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;color:#2b2a27;background:#fbfaf7}main{max-width:360px;padding:24px}h1{font-size:18px;font-weight:600;margin:0 0 6px}p{margin:0;color:#6b6760}@media (prefers-color-scheme:dark){body{background:#1c1b19;color:#ecebe7}p{color:#a5a198}}</style></head><body><main><h1>${escape(title)}</h1><p>${escape(body)}</p></main></body></html>`;
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'", ...HARDENED } });
}

export function frameDocument(document: string, policy: string): Response {
  return new Response(document, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': policy, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' } });
}
