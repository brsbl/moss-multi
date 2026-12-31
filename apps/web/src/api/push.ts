// POST /api/docs/:id/push (A§17): a CLI push. The acting user's PrincipalDO takes a push token first (an agent spends its
// owner's, so more keys add no rate and nobody else can fill the bucket; denied attempts count), then the DocDO
// re-authorizes the actor in its serialized write, merges against the base and lands the result (sync push.ts); with
// `suggest`, a suggester's merge is recorded as an open suggestion instead.
// Every answer is a PushResponse, refusals included, so the CLI can say why.
import { getServerByName } from 'partyserver';
import { COMMENT_OP_RATE, COMMENTS_SIDECAR_MAX_BYTES, MARKDOWN_MAX_BYTES, PUSH_RATE } from '@moss-multi/protocol/limits';
import { LIMIT_WORDS, OP_ID, type MossFiles, type PushLimit, type PushResponse } from '@moss-multi/protocol/push';
import { changedComments } from '@moss-multi/sync/comment-merge';
import { notifyComment } from './comments.ts';
import { roleAtLeast } from '@moss-multi/protocol/roles';
import { resolvePrincipal, shareTokenOf } from '../auth/principal.ts';
import { createDb } from '../db/client.ts';
import { json } from '../worker/route.ts';
import { actingUserId, resolveDocAccess } from './access.ts';
import type { DocsEnv } from './docs.ts';
import { NO_STORE, notFound, parseJsonObject, readCapped, unauthenticated } from './respond.ts';

export const PUSH_ROUTE = /^\/api\/docs\/([^/]+)\/push$/;
export const MOSS_ROUTE = /^\/api\/docs\/([^/]+)\/moss$/;

const HASH = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

/**
 * The cap on a push body: newText and baseText at the markdown bound with every UTF-16 unit JSON-escaped as six bytes,
 * comments and baseComments at the comments.json bound as their JSON is measured, plus the envelope. A maximal
 * legitimate push fits; nothing larger is buffered. What lands is held to the note's text, structure and storage limits
 * by the DocDO (A§5.1).
 */
export const PUSH_BODY_MAX_BYTES = 6 * 2 * MARKDOWN_MAX_BYTES + 2 * COMMENTS_SIDECAR_MAX_BYTES + 64 * 1024;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const sidecarFits = (value: Record<string, unknown>) => encoder.encode(JSON.stringify(value)).byteLength <= COMMENTS_SIDECAR_MAX_BYTES;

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
  retryAfterSec?: number;
  suggestionId?: string;
  limit?: PushLimit;
  moss?: MossFiles;
  held?: { id: string; reason: 'invalid' | 'too-long' | 'picture' }[];
  created?: { id: string; text: string; rootAuthor?: string }[];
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
  const { newText, baseHash, baseText, force, suggest, opId, comments, baseComments, deferNew } = body ?? {};
  // A suggestion needs suggester; an edit, editor (A§8 capabilities).
  if (!roleAtLeast(access.role, suggest === true ? 'suggester' : 'editor')) return answer({ ok: false, reason: 'forbidden' }, 403);
  if (typeof newText !== 'string' || typeof baseHash !== 'string' || !HASH.test(baseHash) || (baseText !== undefined && typeof baseText !== 'string')) {
    return json({ error: 'bad-request', message: 'A push needs newText and a sha-256 baseHash' }, 400, NO_STORE);
  }
  if (opId !== undefined && (typeof opId !== 'string' || !OP_ID.test(opId))) {
    return json({ error: 'bad-request', message: 'opId is 8 to 128 letters, digits, - or _' }, 400, NO_STORE);
  }
  if ((comments !== undefined && !isObject(comments)) || (baseComments !== undefined && (!isObject(baseComments) || comments === undefined))
    || (deferNew !== undefined && typeof deferNew !== 'boolean') || (comments !== undefined && suggest === true)) {
    return json({ error: 'bad-request', message: 'comments and baseComments are comments.json objects, and a suggestion carries none' }, 400, NO_STORE);
  }
  if (encoder.encode(newText).byteLength > MARKDOWN_MAX_BYTES) return tooLarge('markdown');
  if ((isObject(comments) && !sidecarFits(comments)) || (isObject(baseComments) && !sidecarFits(baseComments))) return tooLarge('state');
  // Comments a push adds or changes spend the comment rate, one each up to a window's worth, as the comment routes do.
  if (isObject(comments)) {
    const changed = changedComments(comments, baseComments ?? {});
    if (changed > 0 && !(await limiter.takeCommentTokens(changed))) {
      const after = String(COMMENT_OP_RATE.windowMs / 1000);
      return answer({ ok: false, reason: 'rate-limited', retryAfterSec: Number(after) }, 429, { 'retry-after': after });
    }
  }
  if (typeof baseText === 'string' && encoder.encode(baseText).byteLength > 2 * MARKDOWN_MAX_BYTES) return tooLarge('markdown');
  const stub = await getServerByName(env.DocDO, docId);
  const verdict = (await stub.push({
    newText,
    baseHash,
    ...(typeof baseText === 'string' ? { baseText } : {}),
    force: force === true,
    suggest: suggest === true,
    ...(typeof opId === 'string' ? { opId } : {}),
    // The file's `source` stands only for a person, or a key acting for the note's owner (her own sync); any other
    // agent's comments are all its own.
    ...(isObject(comments) ? {
      comments, baseComments: isObject(baseComments) ? baseComments : {}, deferNew: deferNew === true,
      keepsSource: principal.type === 'user' || person === access.ownerUserId,
    } : {}),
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
  if (verdict.ok) {
    // A reply or mention the file brought rings the bell as one made in the app does; a replayed answer names none.
    for (const made of verdict.created ?? []) await notifyComment(env, docId, principal, { commentId: made.id, text: made.text, ...(made.rootAuthor ? { rootAuthor: made.rootAuthor } : {}) });
    return answer({
      ok: true, mode: 'edit', applied: verdict.applied ?? 0, failedHunks: verdict.failedHunks ?? [],
      ...(verdict.moss ? { moss: verdict.moss } : {}), ...(verdict.held ? { held: verdict.held } : {}),
    }, 200);
  }
  switch (verdict.reason) {
    case 'base-missing': return answer({ ok: false, reason: 'base-missing' }, 409);
    case 'op-reused': return answer({ ok: false, reason: 'op-reused' }, 409);
    case 'op-done': return answer({ ok: false, reason: 'op-done' }, 409);
    case 'degenerate': return answer({ ok: false, reason: 'degenerate', deletedRatio: verdict.deletedRatio ?? 1 }, 409);
    case 'too-large': return tooLarge(verdict.limit ?? 'state');
    case 'suggest-refused': return answer({ ok: false, reason: 'suggest-refused', message: verdict.message ?? 'the suggestion was refused' }, 409);
    // Someone is in a row this push takes out: the sync waits and sends it again, as for a rate limit.
    case 'row-in-use': return answer({ ok: false, reason: 'rate-limited', retryAfterSec: verdict.retryAfterSec ?? 10, message: 'someone is in a table row this push moves; try again in a few seconds' }, 429, { 'retry-after': String(verdict.retryAfterSec ?? 10) });
    case 'push-unverified': return answer({ ok: false, reason: 'push-unverified', message: verdict.message ?? 'the push would not land exactly as pushed' }, 409);
    case 'role': return answer({ ok: false, reason: 'forbidden' }, 403);
    case 'comment-cap': return json({ error: 'comment-cap', message: 'this note holds too many comments' }, 409, NO_STORE);
    case 'base-mismatch': return json({ error: 'bad-request', message: 'baseText does not hash to baseHash' }, 400, NO_STORE);
    case 'trashed':
    case 'not-found': return notFound();
    case 'unauthenticated': return unauthenticated();
    case 'forbidden': return answer({ ok: false, reason: 'forbidden' }, 403);
    default: return json({ error: verdict.reason ?? 'refused' }, verdict.status ?? 409, NO_STORE);
  }
}

/**
 * GET /api/docs/:id/moss (comments.md §13): the note in moss's own files, for a sync that keeps them, by a signed-in
 * reader. Its clean export is kept as a push base, as a pull's is. Spends a push token: it is a pull's export and more.
 */
export async function handleMossFiles(request: Request, env: DocsEnv, docId: string): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET' });
  const principal = await resolvePrincipal(request, env);
  if (!principal || principal.type === 'anonymous') return unauthenticated();
  const access = await resolveDocAccess(createDb(env.DB), principal, docId, shareTokenOf(request));
  if (!access || access.deleted) return notFound();
  const limiter = await getServerByName(env.PrincipalDO, actingUserId(principal) ?? principal.id);
  if (!(await limiter.takePushToken())) {
    const after = String(PUSH_RATE.windowMs / 1000);
    return json({ error: 'rate-limited' }, 429, { ...NO_STORE, 'retry-after': after });
  }
  const stub = await getServerByName(env.DocDO, docId);
  const result = (await stub.mossFiles({
    reviewer: { id: principal.id, role: access.role },
    actor: { kind: principal.type, principalId: principal.id, sessionId: principal.type === 'user' ? principal.sessionId : null, shareToken: shareTokenOf(request) },
  })) as ({ ok: true } & MossFiles) | { ok: false; status: number; reason: string };
  if (!result.ok) return result.status === 404 ? notFound() : json({ error: result.reason }, result.status, NO_STORE);
  const { ok: _ok, ...files } = result;
  void _ok;
  return json(files, 200, NO_STORE);
}
