// POST /api/convert {markdown, titleLine?}: the file's server form, {content}, as a note created from it would export,
// with nothing stored. The notes sync checks a passage write-back against it, so the server's one converter decides.
// For a signed-in person or an agent, counted per acting person (CONVERT_RATE). The route caps its own body after the
// token is taken, at a note's markdown bound, as a create does: the Worker's 1 MiB JSON cap would refuse a note a
// push can carry.
import { getServerByName } from 'partyserver';
import { CONVERT_RATE, MARKDOWN_MAX_BYTES } from '@moss-multi/protocol/limits';
import { convertNote } from '@moss-multi/sync/convert-note';
import { resolvePrincipal } from '../auth/principal.ts';
import { json } from '../worker/route.ts';
import { actingUserId } from './access.ts';
import type { DocsEnv } from './docs.ts';
import { NO_STORE, parseJsonObject, readCapped, unauthenticated } from './respond.ts';

export const CONVERT_PATH = '/api/convert';
/** The markdown and the JSON around it, every character escaped. */
const BODY_MAX_BYTES = MARKDOWN_MAX_BYTES * 6 + 1024;

export async function handleConvert(request: Request, env: Pick<DocsEnv, 'DB' | 'PrincipalDO' | 'BETTER_AUTH_SECRET' | 'BETTER_AUTH_URL'>): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405, { allow: 'POST' });
  const principal = await resolvePrincipal(request, env as DocsEnv);
  if (!principal || principal.type === 'anonymous') return unauthenticated();
  if (Number(request.headers.get('content-length') ?? 0) > BODY_MAX_BYTES) return json({ error: 'too-large', limit: 'markdown' }, 413, NO_STORE);
  const principalDO = await getServerByName(env.PrincipalDO, actingUserId(principal) ?? principal.id);
  if (!(await principalDO.takeConvertToken())) {
    return json({ error: 'rate-limited' }, 429, { ...NO_STORE, 'retry-after': String(CONVERT_RATE.windowMs / 1000) });
  }
  const text = await readCapped(request, BODY_MAX_BYTES);
  if (text === 'too-large') return json({ error: 'too-large', limit: 'markdown' }, 413, NO_STORE);
  const body = text === null ? null : parseJsonObject(text);
  if (!body || typeof body.markdown !== 'string' || ('titleLine' in body && typeof body.titleLine !== 'boolean')) return json({ error: 'bad-request' }, 400, NO_STORE);
  if (new TextEncoder().encode(body.markdown).byteLength > MARKDOWN_MAX_BYTES) return json({ error: 'too-large', limit: 'markdown' }, 413, NO_STORE);
  try {
    return json({ content: convertNote(body.markdown, body.titleLine === true) }, 200, NO_STORE);
  } catch {
    // Markdown past the converter's work budget, or frontmatter past its expansion budget.
    return json({ error: 'too-large', limit: 'structure' }, 413, NO_STORE);
  }
}
