// POST /api/docs/:id/push (A§17): a CLI push. The acting user's PrincipalDO takes a push token first (an agent spends its
// owner's, so more keys add no rate and nobody else can fill the bucket; denied attempts count), then the DocDO
// re-authorizes the actor in its serialized write, merges against the base and lands the result (sync push.ts); with
// `suggest`, a suggester's merge is recorded as an open suggestion instead.
// Every answer is a PushResponse, refusals included, so the CLI can say why.
import { getServerByName } from 'partyserver';
import { MARKDOWN_MAX_BYTES, PUSH_RATE } from '@moss-multi/protocol/limits';
import { LIMIT_WORDS, OP_ID, type PushLimit, type PushResponse } from '@moss-multi/protocol/push';
import { roleAtLeast } from '@moss-multi/protocol/roles';
import { resolvePrincipal, shareTokenOf } from '../auth/principal.ts';
import { createDb } from '../db/client.ts';
import { json } from '../worker/route.ts';
import { actingUserId, resolveDocAccess } from './access.ts';
import type { DocsEnv } from './docs.ts';
import { NO_STORE, notFound, parseJsonObject, readCapped, unauthenticated } from './respond.ts';

export const PUSH_ROUTE = /^\/api\/docs\/([^/]+)\/push$/;

const HASH = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

/**
 * The cap on a push body: newText and baseText at the markdown bound with every UTF-16 unit JSON-escaped as six bytes,
 * plus the envelope. A maximal legitimate push fits; nothing larger is buffered. What lands is held to the note's text,
 * structure and storage limits by the DocDO (A§5.1).
 */
export const PUSH_BODY_MAX_BYTES = 6 * 2 * MARKDOWN_MAX_BYTES + 64 * 1024;

const answer = (body: PushResponse, status: number, headers: Record<string, string> = {}) => json(body, status, { ...NO_STORE, ...headers });

/** A 413 naming the limit the push met, with the CLI's words for it. */
const tooLarge = (limit: PushLimit) => answer({ ok: false, reason: 'too-large', limit, message: `too large: ${LIMIT_WORDS[limit]}` }, 413);

interface Verdict {
  ok: boolean;
  status?: number;
  reason?: string;
  applied?: number;
  failedHunks?: string[];
  deletedRatio?: number;
  message?: string;
  suggestionId?: string;
  limit?: PushLimit;
}

export async function handlePush(request: Request, env: DocsEnv, docId: string): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'method-not-allowed' }, 405, { allow: 'POST' });
  const principal = await resolvePrincipal(request, env);
  if (!principal || principal.type === 'anonymous') return unauthenticated();
  const resolve = () => resolveDocAccess(createDb(env.DB), principal, docId, shareTokenOf(request));
  // A push body can run to megabytes, so it is read only for a principal who may push at all, after a declared
  // oversize is refused and the acting person's push token is taken (an agent spends its owner's; denied attempts count).
  const early = await resolve();
  if (!early || early.deleted) return notFound();
  if (!roleAtLeast(early.role, 'suggester')) return answer({ ok: false, reason: 'forbidden' }, 403);
  if (Number(request.headers.get('content-length') ?? 0) > PUSH_BODY_MAX_BYTES) return tooLarge('markdown');
  const person = actingUserId(principal) ?? principal.id;
  const limiter = await getServerByName(env.PrincipalDO, person);
  if (!(await limiter.takePushToken())) {
    const after = String(PUSH_RATE.windowMs / 1000);
    return answer({ ok: false, reason: 'rate-limited', retryAfterSec: Number(after) }, 429, { 'retry-after': after });
  }
  const text = await readCapped(request, PUSH_BODY_MAX_BYTES);
  if (text === 'too-large') return tooLarge('markdown');
  const body = text === null ? null : parseJsonObject(text);
  // Access resolves again once the body is in, so a revocation, demotion or trash during a slow body still wins.
  const access = await resolve();
  if (!access || access.deleted) return notFound();
  const { newText, baseHash, baseText, force, suggest, opId } = body ?? {};
  // A suggestion needs suggester; an edit, editor (A§8 capabilities).
  if (!roleAtLeast(access.role, suggest === true ? 'suggester' : 'editor')) return answer({ ok: false, reason: 'forbidden' }, 403);
  if (typeof newText !== 'string' || typeof baseHash !== 'string' || !HASH.test(baseHash) || (baseText !== undefined && typeof baseText !== 'string')) {
    return json({ error: 'bad-request', message: 'A push needs newText and a sha-256 baseHash' }, 400, NO_STORE);
  }
  if (opId !== undefined && (typeof opId !== 'string' || !OP_ID.test(opId))) {
    return json({ error: 'bad-request', message: 'opId is 8 to 128 letters, digits, - or _' }, 400, NO_STORE);
  }
  if (encoder.encode(newText).byteLength > MARKDOWN_MAX_BYTES) return tooLarge('markdown');
  if (typeof baseText === 'string' && encoder.encode(baseText).byteLength > 2 * MARKDOWN_MAX_BYTES) return tooLarge('markdown');
  const stub = await getServerByName(env.DocDO, docId);
  const verdict = (await stub.push({
    newText,
    baseHash,
    ...(typeof baseText === 'string' ? { baseText } : {}),
    force: force === true,
    suggest: suggest === true,
    ...(typeof opId === 'string' ? { opId } : {}),
    authorName: principal.name,
    // An agent's push shows it, Bot-badged, in the face pile of everyone in the note (A§10.7).
    ...(principal.type === 'agent' ? { presence: { id: principal.id, name: principal.name } } : {}),
    reviewer: { id: principal.id, role: access.role },
    actor: {
      kind: principal.type,
      principalId: principal.id,
      sessionId: principal.type === 'user' ? principal.sessionId : null,
      shareToken: shareTokenOf(request),
    },
  })) as Verdict;
  if (verdict.ok && verdict.suggestionId) return answer({ ok: true, mode: 'suggest', suggestionId: verdict.suggestionId, failedHunks: verdict.failedHunks ?? [] }, 200);
  if (verdict.ok) return answer({ ok: true, mode: 'edit', applied: verdict.applied ?? 0, failedHunks: verdict.failedHunks ?? [] }, 200);
  switch (verdict.reason) {
    case 'base-missing': return answer({ ok: false, reason: 'base-missing' }, 409);
    case 'op-reused': return answer({ ok: false, reason: 'op-reused' }, 409);
    case 'op-done': return answer({ ok: false, reason: 'op-done' }, 409);
    case 'degenerate': return answer({ ok: false, reason: 'degenerate', deletedRatio: verdict.deletedRatio ?? 1 }, 409);
    case 'too-large': return tooLarge(verdict.limit ?? 'state');
    case 'suggest-refused': return answer({ ok: false, reason: 'suggest-refused', message: verdict.message ?? 'the suggestion was refused' }, 409);
    case 'push-unverified': return answer({ ok: false, reason: 'push-unverified', message: verdict.message ?? 'the push would not land exactly as pushed' }, 409);
    case 'role': return answer({ ok: false, reason: 'forbidden' }, 403);
    case 'base-mismatch': return json({ error: 'bad-request', message: 'baseText does not hash to baseHash' }, 400, NO_STORE);
    case 'trashed':
    case 'not-found': return notFound();
    case 'unauthenticated': return unauthenticated();
    case 'forbidden': return answer({ ok: false, reason: 'forbidden' }, 403);
    default: return json({ error: verdict.reason ?? 'refused' }, verdict.status ?? 409, NO_STORE);
  }
}
