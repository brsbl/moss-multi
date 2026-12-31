// The comment REST API (docs/design/comments.md §4, §12), for a commenter or above: create and reply, resolve, edit,
// delete and react. The author is the server principal, never the body; the PrincipalDO counts 60 comment operations a
// minute per principal; the DocDO re-authorizes the actor in the same serialized write (A§8), enforces authorship and writes the records through writeComments.
// After a create or reply the Worker writes the bell's rows: mentioned people and the thread's author on a reply, each
// a user whose live access gates the row's own insert, never the actor and never an agent.
import { getServerByName } from 'partyserver';
import { MAX_QUOTE } from '@moss-multi/core/anchor-frame';
import { COMMENT_OP_RATE, COMMENT_TEXT_MAX, CREATE_BODY_MAX_BYTES } from '@moss-multi/protocol/limits';
import type { CommentActor, CommentDeleteScope, CommentListing, CommentResult } from '@moss-multi/sync';
import { roleAtLeast } from '@moss-multi/protocol/roles';
import { DOC_LIMIT_NOTICE } from '@moss-multi/protocol/sync';
import { resolvePrincipal, shareTokenOf, type Principal } from '../auth/principal.ts';
import { createDb, inJson, type Db } from '../db/client.ts';
import { agents, user } from '../db/schema.ts';
import { json } from '../worker/route.ts';
import { actingUserId, MAX_FOLDER_DEPTH, resolveDocAccess } from './access.ts';
import type { DocsEnv } from './docs.ts';
import { notify } from './invites.ts';
import { JSON_BODY_MAX_BYTES, NO_STORE, notFound, readJsonObject, unauthenticated } from './respond.ts';

/** A create or edit body: the longest text and quote the DocDO takes, every UTF-16 unit escaped, plus the fields. */
export const COMMENT_BODY_MAX_BYTES = (COMMENT_TEXT_MAX + MAX_QUOTE) * 6 + JSON_BODY_MAX_BYTES;

/** Moss's marker ids, which the client proposes so its composer can show the comment before the record arrives. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Mentioned people notified per comment; more mentions are kept in the text but notify nobody. */
export const MENTIONS_NOTIFIED = 20;
/** A person mention in moss's comment encoding: U+2063 `@person:Name` U+2062 principal id U+2064 (comments.md §12). */
const PERSON_MENTION = /⁣@person:[^⁢⁣⁤]*⁢([^⁢⁣⁤]+)⁤/g;

type Actor = Exclude<Principal, { type: 'anonymous' }>;

/** The principal ids a comment's text mentions, in order, once each. */
export function mentionedIds(text: string): string[] {
  return [...new Set([...text.matchAll(PERSON_MENTION)].map((match) => match[1]!.trim()).filter(Boolean))];
}

/**
 * Who the DocDO re-resolves inside its serialized write (A§8 pull validation): the principal with its session or key
 * and the request's share token, so a change committed after admission still refuses the write.
 */
function actorOf(principal: Actor, request: Request): CommentActor {
  return {
    kind: principal.type,
    principalId: principal.id,
    sessionId: principal.type === 'user' ? principal.sessionId : null,
    shareToken: shareTokenOf(request),
  };
}

/** Resolves the caller as a commenter or above on `docId` and reads the body; the DocDO re-checks it at the write. */
async function admit(request: Request, env: DocsEnv, docId: string, max = COMMENT_BODY_MAX_BYTES): Promise<{ principal: Actor; actor: CommentActor; body: Record<string, unknown> } | Response> {
  const principal = await resolvePrincipal(request, env);
  if (!principal || principal.type === 'anonymous') return json({ error: 'unauthenticated', message: 'Sign in to comment' }, 401, NO_STORE);
  // The body is read before access resolves, so a stalled body cannot outlive a revocation or a trash.
  const body: Record<string, unknown> = request.method === 'DELETE' ? {} : ((await readJsonObject(request, max)) ?? {});
  const access = await resolveDocAccess(createDb(env.DB), principal, docId, shareTokenOf(request));
  if (!access || access.deleted) return notFound();
  if (!roleAtLeast(access.role, 'commenter')) return json({ error: 'forbidden', message: "You can't comment on this note." }, 403, NO_STORE);
  return { principal, actor: actorOf(principal, request), body };
}

/** One comment token from the acting person's window: an agent spends its owner's, so keys add no rate. */
async function takeToken(env: DocsEnv, principal: Actor): Promise<Response | null> {
  const principalDO = await getServerByName(env.PrincipalDO, actingUserId(principal) ?? principal.id);
  if (await principalDO.takeCommentToken()) return null;
  return json({ error: 'rate-limited' }, 429, { ...NO_STORE, 'retry-after': String(COMMENT_OP_RATE.windowMs / 1000) });
}

const bad = () => json({ error: 'bad-request' }, 400, NO_STORE);
/** A refusal; past the note's text or structure limit it names the limit and says so, as note creation does (A§5.1). */
const refused = (result: Extract<CommentResult, { ok: false }>) => json(
  result.limit && result.limit !== 'state' ? { error: result.error, limit: result.limit, message: DOC_LIMIT_NOTICE[result.limit] } : { error: result.error },
  result.status, NO_STORE,
);
const sourceOf = (principal: Actor) => (principal.type === 'agent' ? 'external' : 'user');

export async function createComment(request: Request, env: DocsEnv, docId: string): Promise<Response> {
  const admitted = await admit(request, env, docId);
  if (admitted instanceof Response) return admitted;
  const { principal, actor, body } = admitted;
  const { id, text, parentId, anchor, area } = body;
  if (typeof id !== 'string' || !ID.test(id) || typeof text !== 'string') return bad();
  if (area !== undefined && (typeof area !== 'object' || area === null || Array.isArray(area))) return bad();
  if (parentId !== undefined && (typeof parentId !== 'string' || !ID.test(parentId))) return bad();
  if (anchor !== undefined && (typeof anchor !== 'object' || anchor === null || Array.isArray(anchor))) return bad();
  const limited = await takeToken(env, principal);
  if (limited) return limited;
  const stub = await getServerByName(env.DocDO, docId);
  const result = (await stub.createComment({
    actor,
    author: principal.id,
    source: sourceOf(principal),
    id,
    text,
    ...(parentId !== undefined ? { parentId: parentId as string } : {}),
    ...(anchor !== undefined ? { anchor: anchor as never } : {}),
    ...(area !== undefined ? { area } : {}),
  })) as CommentResult;
  if (!result.ok) return refused(result);
  await notifyComment(env, docId, principal, { commentId: id, text, rootAuthor: result.rootAuthor });
  return json({ comment: { id: result.id, quote: result.quote } }, 201, NO_STORE);
}

/**
 * POST /api/docs/:id/comments/:commentId/resolve `{resolved, from?}` (comments.md §12): a commenter or above resolves or
 * reopens a thread; it counts against the same per-principal comment rate as a create. With `from`, the state the
 * caller last saw, a thread resolved or reopened since is refused (409).
 */
export async function resolveComment(request: Request, env: DocsEnv, docId: string, commentId: string): Promise<Response> {
  const admitted = await admit(request, env, docId);
  if (admitted instanceof Response) return admitted;
  const { principal, actor, body } = admitted;
  const { resolved, from } = body;
  if (!ID.test(commentId) || typeof resolved !== 'boolean' || (from !== undefined && typeof from !== 'boolean')) return bad();
  const limited = await takeToken(env, principal);
  if (limited) return limited;
  const stub = await getServerByName(env.DocDO, docId);
  const result = (await stub.resolveComment({ actor, id: commentId, resolved, by: sourceOf(principal), ...(from === undefined ? {} : { from }) })) as CommentResult;
  if (!result.ok) return refused(result);
  return json({ comment: { id: commentId, resolved } }, 200, NO_STORE);
}

/**
 * PATCH /api/docs/:id/comments/:commentId `{text, from?}` or `{area}`: the author edits their comment's text, or the
 * part of the picture it covers (comments.md §15); 403 for anyone else. With `from`, the text they last saw, one
 * edited since is refused (409).
 */
export async function editComment(request: Request, env: DocsEnv, docId: string, commentId: string): Promise<Response> {
  const admitted = await admit(request, env, docId);
  if (admitted instanceof Response) return admitted;
  const { principal, actor, body } = admitted;
  const { text, area, from } = body;
  if (!ID.test(commentId) || (typeof text === 'string') === (area !== undefined) || (text !== undefined && typeof text !== 'string')
    || (from !== undefined && typeof from !== 'string')) return bad();
  const limited = await takeToken(env, principal);
  if (limited) return limited;
  const stub = await getServerByName(env.DocDO, docId);
  const result = (await stub.editComment({
    actor, id: commentId, author: principal.id, ...(area !== undefined ? { area } : { text: text as string, ...(from === undefined ? {} : { from }) }),
  })) as CommentResult;
  if (!result.ok) return refused(result);
  return json({ comment: { id: commentId } }, 200, NO_STORE);
}

/**
 * DELETE /api/docs/:id/comments/:commentId[?scope=thread]: the author deletes their comment; a thread delete is the
 * root author's. Deleting a root with replies promotes the oldest reply (comments.md §12).
 */
export async function deleteComment(request: Request, env: DocsEnv, docId: string, commentId: string): Promise<Response> {
  const admitted = await admit(request, env, docId);
  if (admitted instanceof Response) return admitted;
  const { principal, actor } = admitted;
  const scope = new URL(request.url).searchParams.get('scope') ?? 'comment';
  if (!ID.test(commentId) || (scope !== 'comment' && scope !== 'thread')) return bad();
  const limited = await takeToken(env, principal);
  if (limited) return limited;
  const stub = await getServerByName(env.DocDO, docId);
  const result = (await stub.deleteComment({ actor, id: commentId, author: principal.id, scope: scope as CommentDeleteScope })) as CommentResult;
  if (!result.ok) return refused(result);
  return json({ deleted: { id: commentId, ...(result.promoted ? { promoted: result.promoted } : {}) } }, 200, NO_STORE);
}

/** POST /api/docs/:id/comments/:commentId/reactions `{emoji, on}`: the caller's own reaction, added or removed. */
export async function reactComment(request: Request, env: DocsEnv, docId: string, commentId: string): Promise<Response> {
  const admitted = await admit(request, env, docId);
  if (admitted instanceof Response) return admitted;
  const { principal, actor, body } = admitted;
  const { emoji, on } = body;
  if (!ID.test(commentId) || typeof emoji !== 'string' || typeof on !== 'boolean') return bad();
  const limited = await takeToken(env, principal);
  if (limited) return limited;
  const stub = await getServerByName(env.DocDO, docId);
  const result = (await stub.reactComment({ actor, id: commentId, principal: principal.id, emoji, on })) as CommentResult;
  if (!result.ok) return refused(result);
  return json({ reaction: { id: commentId, emoji, on } }, 200, NO_STORE);
}

/**
 * Writes the wanted rows (`?1`, `[userId, type, rowId]` triples) in one statement, each only while its person is a user
 * who can open doc `?4` at that moment: it is live under live folders, and they own it or hold a grant on it or on a
 * folder above it (a link alone is not membership; resolveDocAccess without a token). Returns who got a row.
 */
const NOTIFY = `WITH RECURSIVE chain(id, parent_id, deleted_at, depth) AS (
    SELECT f.id, f.parent_id, f.deleted_at, 1 FROM folders f JOIN docs d ON d.folder_id = f.id WHERE d.id = ?4
    UNION ALL SELECT f.id, f.parent_id, f.deleted_at, chain.depth + 1 FROM folders f JOIN chain ON f.id = chain.parent_id
      WHERE chain.depth < ${MAX_FOLDER_DEPTH}
  ), wanted(user_id, type, id) AS (
    SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?1)
  )
  INSERT INTO notifications (id, user_id, type, payload_json, created_at)
  SELECT w.id, w.user_id, w.type, ?2, ?3 FROM wanted w JOIN "user" u ON u.id = w.user_id JOIN docs d ON d.id = ?4
  WHERE d.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM chain WHERE deleted_at IS NOT NULL)
    AND (d.owner_user_id = w.user_id
      OR EXISTS (SELECT 1 FROM doc_members m WHERE m.doc_id = d.id AND m.principal_id = w.user_id)
      OR EXISTS (SELECT 1 FROM folder_members m JOIN chain ON m.folder_id = chain.id WHERE m.principal_id = w.user_id))
  RETURNING user_id AS userId`;

/**
 * The bell's rows for a new comment (comments.md §12): `mention` for each mentioned person and `comment-reply` for the
 * thread's author on a reply, one row per person. Only user accounts get rows (an agent has no bell), each gated on
 * live access in the insert itself, and never the actor. A failure here loses only the notices, never the comment.
 */
async function notifyComment(env: DocsEnv, docId: string, actor: Actor, comment: { commentId: string; text: string; rootAuthor?: string }): Promise<void> {
  try {
    const wanted = new Map<string, 'mention' | 'comment-reply'>();
    for (const id of mentionedIds(comment.text).slice(0, MENTIONS_NOTIFIED)) wanted.set(id, 'mention');
    if (comment.rootAuthor && !wanted.has(comment.rootAuthor)) wanted.set(comment.rootAuthor, 'comment-reply');
    wanted.delete(actor.id);
    if (!wanted.size) return;
    const rows = JSON.stringify([...wanted].map(([id, type]) => [id, type, crypto.randomUUID()]));
    const payload = JSON.stringify({ targetType: 'doc', targetId: docId, by: actor.id, commentId: comment.commentId });
    const { results } = await env.DB.prepare(NOTIFY).bind(rows, payload, Date.now(), docId).all<{ userId: string }>();
    for (const { userId } of results) notify(env, userId, 'notifications');
  } catch (error) {
    console.error('comment notifications failed', error);
  }
}

/** Each author's display name and kind: a person by their name, an agent by its own; never an email. */
async function authorsOf(db: Db, ids: string[]): Promise<Map<string, { id: string; name: string; type: 'user' | 'agent' }>> {
  const out = new Map<string, { id: string; name: string; type: 'user' | 'agent' }>();
  if (!ids.length) return out;
  const [people, bots] = await Promise.all([
    db.select({ id: user.id, name: user.name }).from(user).where(inJson(user.id, ids)),
    db.select({ id: agents.id, name: agents.name }).from(agents).where(inJson(agents.id, ids)),
  ]);
  for (const { id, name } of people) out.set(id, { id, name, type: 'user' });
  for (const { id, name } of bots) out.set(id, { id, name, type: 'agent' });
  return out;
}

/**
 * GET /api/docs/:id/comments (A§17 `comments`): every comment thread for any reader, each root followed by its
 * replies, with authors named, and `contentHash`, the sha256 of the export they go with; the DocDO re-authorizes the
 * reader in its serialized turn (A§8). `?markers=1` adds `marked`: that export with moss's `%%m:` markers around
 * each anchored thread, or null when they cannot be placed (comments.md §13).
 */
export async function listDocComments(request: Request, env: DocsEnv, docId: string): Promise<Response> {
  const principal = await resolvePrincipal(request, env);
  if (!principal) return unauthenticated();
  const db = createDb(env.DB);
  const access = await resolveDocAccess(db, principal, docId, shareTokenOf(request));
  if (!access || access.deleted) return notFound();
  if (principal.type === 'anonymous') return json({ error: 'unauthenticated', message: 'Sign in to read comments' }, 401, NO_STORE);
  const stub = await getServerByName(env.DocDO, docId);
  const marked = new URL(request.url).searchParams.get('markers') === '1';
  const result = (await stub.listComments({ reviewer: { id: principal.id, role: access.role }, actor: actorOf(principal, request), ...(marked ? { marked } : {}) })) as
    { ok: true; comments: CommentListing[]; contentHash: string; marked?: string | null } | { ok: false; status: number; reason: string };
  if (!result.ok) return result.status === 404 ? notFound() : json({ error: result.reason }, result.status, NO_STORE);
  const names = await authorsOf(db, [...new Set(result.comments.map((comment) => comment.author))]);
  const comments = result.comments.map((comment) => ({
    ...comment,
    author: names.get(comment.author) ?? { id: comment.author, name: 'Someone', type: 'user' as const },
  }));
  return json({ comments, contentHash: result.contentHash, ...(result.marked !== undefined ? { marked: result.marked } : {}) }, 200, NO_STORE);
}

/**
 * POST /api/docs/:id/comment-import `{comments, markdown?}` (comments.md §13): a commenter or above adds a file's new
 * comments, moss's comments.json entries for them, each root anchored from its `%%m:` markers in `markdown` when
 * that body is the doc's. The caller is the author of each; one comment token per call.
 */
export async function importComments(request: Request, env: DocsEnv, docId: string): Promise<Response> {
  // A note's body and its sidecar, as a create carries them.
  const admitted = await admit(request, env, docId, CREATE_BODY_MAX_BYTES);
  if (admitted instanceof Response) return admitted;
  const { principal, actor, body } = admitted;
  const { comments, markdown } = body;
  if (!comments || typeof comments !== 'object' || Array.isArray(comments) || (markdown !== undefined && typeof markdown !== 'string')) return bad();
  const limited = await takeToken(env, principal);
  if (limited) return limited;
  const stub = await getServerByName(env.DocDO, docId);
  const result = (await stub.importComments({
    actor, author: principal.id, comments: comments as Record<string, unknown>, ...(markdown !== undefined ? { markdown: markdown as string } : {}),
  })) as { ok: true; imported: string[] } | CommentResult;
  if (!result.ok) return refused(result);
  return json({ imported: 'imported' in result ? result.imported : [] }, 200, NO_STORE);
}
