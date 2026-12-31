// /api/docs. GET lists the docs the caller can open (the CLI; T7.1). POST writes the D1 row in a folder the caller may edit, then DocDO.create seeds the doc (A§9 "+ Note").
// GET /api/docs/:id is the doc and the caller's role on it; DELETE and POST /restore are trash.ts; /members is the
// members API (members.ts) and /links the share links (links.ts); GET /api/docs/:id/instance is the owner-only DO probe
// (A§19), which reads nothing from the doc; GET /api/docs/:id/content is the doc's markdown export (?view=working adds
// open suggestions) and POST /push a CLI push (push.ts); /suggestions/:sid/* is suggestions.ts; /versions is versions.ts; /comments and its
// edit, delete, resolve and reactions routes are comments.ts. A missing doc and one the caller cannot open get the same 404 on every route (A§8).
import { eq } from 'drizzle-orm';
import { getServerByName } from 'partyserver';
import { liftTitleLine } from '@moss-multi/sync/title-line';
import {
  COMMENTS_SIDECAR_MAX_BYTES, CREATE_BODY_MAX_BYTES, DOC_CREATE_RATE, MARKDOWN_MAX_BYTES, REST_WRITE_RATE, LIVE_NOTE_CAP,
} from '@moss-multi/protocol/limits';
import { OP_ID } from '@moss-multi/protocol/push';
import { roleAtLeast } from '@moss-multi/protocol/roles';
import { DOC_LIMIT_NOTICE, docLimitOf, renameRefusalOf, type DocLimit } from '@moss-multi/protocol/sync';
import type { AuthEnv } from '../auth/auth.ts';
import { resolvePrincipal, shareTokenOf, type Principal } from '../auth/principal.ts';
import { createDb, type Db } from '../db/client.ts';
import { docs } from '../db/schema.ts';
import type { AppEnv } from '../env.ts';
import { json } from '../worker/route.ts';
import {
  accessibleDocs, accessibleFolders, actingUserId, actorLive, editsLiveFolder, liveLink, liveNotesBy, readsLiveDoc, resolveDocAccess,
  resolveFolderAccess, writeActor, writeActorArgs, type WriteActor,
} from './access.ts';
import { admitDuplicateMedia, copyMedia } from './assets.ts';
import { createComment, deleteComment, editComment, listDocComments, reactComment, resolveComment } from './comments.ts';
import { admitWorkingExport, handleSuggestion, listSuggestions, SUGGESTION_ROUTE, SUGGESTIONS_ROUTE, workingRateLimited } from './suggestions.ts';
import { folderNotFound, liveIn, moveDoc, upFrom, vaultOf } from './folders.ts';
import { handleInviteLinks } from './invites.ts';
import { handleLinks } from './links.ts';
import { handleMembers, type MembersEnv } from './members.ts';
import { restoreDoc, trashDoc } from './trash.ts';
import { handleMossFiles, handlePush, MOSS_ROUTE, PUSH_ROUTE } from './push.ts';
import { handleVersions, VERSIONS_ROUTE } from './versions.ts';
import { handleRemovals, REMOVALS_ROUTE } from './removals.ts';
import { NO_STORE, notFound, parseJsonObject, readCapped, readJsonObject, refuse, unauthenticated } from './respond.ts';
import { ensureDefaultVault } from './vaults.ts';

export type DocsEnv = AuthEnv & Pick<AppEnv, 'DocDO' | 'PrincipalDO'> & MembersEnv & Partial<Pick<AppEnv, 'ASSETS'>>;

const DOC = /^\/api\/docs\/([^/]+)$/;
/** How far behind now a doc listing's `next` runs (see listDocs). */
export const CHANGED_SINCE_MARGIN_MS = 30_000;
const MEMBERS = /^\/api\/docs\/([^/]+)\/members$/;
const INVITES = /^\/api\/docs\/([^/]+)\/invites$/;
const LINKS = /^\/api\/docs\/([^/]+)\/links(?:\/([^/]+))?$/;
const INSTANCE = /^\/api\/docs\/([^/]+)\/instance$/;
const CONTENT = /^\/api\/docs\/([^/]+)\/content$/;
const COMMENTS = /^\/api\/docs\/([^/]+)\/comments$/;
const RESOLVE = /^\/api\/docs\/([^/]+)\/comments\/([^/]+)\/resolve$/;
const COMMENT = /^\/api\/docs\/([^/]+)\/comments\/([^/]+)$/;
const REACTIONS = /^\/api\/docs\/([^/]+)\/comments\/([^/]+)\/reactions$/;

export interface DocRecord {
  id: string;
  folderId: string;
  title: string;
  filename: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * Inserts the row only while its folder is still live in its vault (a trash may be under way), `actor` can still edit
 * in it, and the acting user has fewer than LIVE_NOTE_CAP live notes, all in the one statement; null when the folder
 * or the access is gone, `full` at the cap. The cap is the creator's, never the vault's, so a collaborator cannot fill
 * an owner's vault shut. A duplicate also needs `actor` to still read its live `sourceDocId` in that statement.
 */
async function insertDoc(env: DocsEnv, db: Db, actor: WriteActor,
  row: { folderId: string; ownerUserId: string; createdBy: string; actingUserId: string; sourceDocId?: string; id?: string }): Promise<DocRecord | 'full' | null> {
  const id = row.id ?? crypto.randomUUID();
  const now = Date.now();
  const doc = { id, folderId: row.folderId, title: '', filename: `pending-${id}.md`, createdAt: now, updatedAt: now };
  const vault = await vaultOf(db, row.folderId);
  const inserted = await env.DB.prepare(`WITH RECURSIVE ${upFrom(1)}
    INSERT INTO docs (id, owner_user_id, created_by, folder_id, title, filename, created_at, updated_at)
    SELECT ?2, ?3, ?4, ?1, '', ?5, ?6, ?6 WHERE ${liveIn(7)} AND ${liveNotesBy(8)} < ${LIVE_NOTE_CAP} AND ${editsLiveFolder(1, 9)}
      ${row.sourceDocId ? `AND ${readsLiveDoc(15, 9)}` : ''}`)
    .bind(row.folderId, id, row.ownerUserId, row.createdBy, doc.filename, now, vault, row.actingUserId, ...writeActorArgs(actor, now),
      ...(row.sourceDocId ? [row.sourceDocId] : [])).run();
  if ((inserted.meta?.changes ?? 0) > 0) return doc;
  const live = await env.DB.prepare(`SELECT ${liveNotesBy(1)} AS n`).bind(row.actingUserId).first<{ n: number }>();
  return (live?.n ?? 0) >= LIVE_NOTE_CAP ? 'full' : null;
}

/** Why a note insert whose checks passed wrote nothing: the caller's credential or access to the folder went first. */
async function refuseInsert(env: DocsEnv, db: Db, principal: Principal, actor: WriteActor, folderId: string): Promise<Response> {
  if (!(await actorLive(env.DB, actor))) return unauthenticated();
  const folder = await resolveFolderAccess(db, principal, folderId, actor.shareToken);
  if (folder && !folder.deleted && !roleAtLeast(folder.role, 'editor')) {
    return json({ error: 'forbidden', message: 'You can view this folder but not add notes to it.' }, 403, NO_STORE);
  }
  return folderNotFound();
}

/** A note id a caller may choose (the id moss already gave the note, in its meta.json): a lowercase UUID. */
const CHOSEN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The id is another note's, or a note this caller made under another op id: nothing was made. */
const idTaken = () => refuse(409, 'id-taken', 'A note with that id already exists.');
const opReused = () => refuse(409, 'op-reused', 'That op id was used for another request.');

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const noteCap = () => refuse(409, 'note-cap',
  `You have ${LIVE_NOTE_CAP.toLocaleString('en-US')} notes, the limit. Move some to Trash to make new ones.`);

/** 413 doc-cap; past the text or structure limit it names the limit and says so (A§5.1). */
const docCap = (limit: DocLimit = 'state') =>
  json(limit === 'state' ? { error: 'doc-cap' } : { error: 'doc-cap', limit, message: DOC_LIMIT_NOTICE[limit] }, 413, NO_STORE);

/** The created note's listing fields, as D1 holds them once its DocDO is seeded. */
async function projectedDoc(db: Db, id: string) {
  const [projected] = await db.select({ id: docs.id, folderId: docs.folderId, title: docs.title, filename: docs.filename, createdAt: docs.createdAt, updatedAt: docs.updatedAt }).from(docs).where(eq(docs.id, id));
  return projected;
}

/**
 * Seeds the DocDO through `run`; a seeded doc is 201 {doc, role}, plus `content` when `run` answers the created
 * revision's export. A failed seed deletes the row only when the DocDO holds nothing of it (doc-cap is 413); a note
 * written but not finished keeps its row and is 503, and the same create sent again finishes it.
 */
async function seeded(env: DocsEnv, db: Db, doc: DocRecord, role: string, run: () => Promise<unknown>): Promise<Response> {
  let content: unknown;
  try {
    content = await run();
  } catch (error) {
    const state = await (await getServerByName(env.DocDO, doc.id)).createState().then((answer) => answer.state, () => null);
    if (state === 'empty') await db.delete(docs).where(eq(docs.id, doc.id));
    const limit = docLimitOf(error);
    if (limit && state === 'empty') return docCap(limit);
    if (error instanceof Error && error.message === 'media-refused' && state === 'empty') return notFound();
    if (state !== 'empty') {
      console.error(`note ${doc.id} was not finished; its row stays for the create sent again`, error);
      return refuse(503, 'unavailable', 'The note was not finished. Send the same request again to finish it.');
    }
    throw error;
  }
  return json({ doc: await projectedDoc(db, doc.id), role, ...(typeof content === 'string' ? { content } : {}) }, 201, NO_STORE);
}

/**
 * One note minted by the acting user (an agent's owner, so their keys share it), taken before any row, DocDO or media
 * work (A§5.2, A§18); the 429 to send past DOC_CREATE_RATE or DOC_CREATE_DAILY.
 */
async function takeCreateToken(env: DocsEnv, principal: Exclude<Principal, { type: 'anonymous' }>): Promise<Response | null> {
  const userId = actingUserId(principal)!;
  const taken = await (await getServerByName(env.PrincipalDO, userId)).takeCreateToken();
  if (taken === true) return null;
  const waitMs = Number(taken);
  const message = waitMs > DOC_CREATE_RATE.windowMs
    ? 'You’ve made a lot of new notes today. Try again later.'
    : 'Too many new notes at once. Wait a minute and try again.';
  return json({ error: 'rate-limited', message }, 429, { ...NO_STORE, 'retry-after': String(Math.max(1, Math.ceil(waitMs / 1000))) });
}

async function createDoc(request: Request, env: DocsEnv): Promise<Response> {
  const principal = await resolvePrincipal(request, env);
  if (!principal || principal.type === 'anonymous') return unauthenticated();
  const userId = principal.type === 'agent' ? principal.ownerUserId : principal.id;
  // The token is charged before the body is read, and an oversized body is refused before either.
  if (Number(request.headers.get('content-length') ?? 0) > CREATE_BODY_MAX_BYTES) return docCap();
  const throttled = await takeCreateToken(env, principal);
  if (throttled) return throttled;
  const text = await readCapped(request, CREATE_BODY_MAX_BYTES);
  if (text === 'too-large') return docCap();
  const body = text === null ? null : parseJsonObject(text);
  if (!body) return json({ error: 'bad-request' }, 400);
  if ('markdown' in body && typeof body.markdown !== 'string') return json({ error: 'bad-request' }, 400, NO_STORE);
  // `id`: the note keeps the id it already has elsewhere (moss's meta.json), so a copy follows it by id.
  if ('id' in body && (typeof body.id !== 'string' || !CHOSEN_ID.test(body.id))) return json({ error: 'bad-request' }, 400, NO_STORE);
  // `opId`: the client's id for this create; sent again under it, the create answers with the note it made.
  if ('opId' in body && (typeof body.opId !== 'string' || !OP_ID.test(body.opId))) return json({ error: 'bad-request' }, 400, NO_STORE);
  const chosenId = typeof body.id === 'string' ? body.id : undefined;
  const opId = typeof body.opId === 'string' ? body.opId : undefined;
  if (typeof body.markdown === 'string' && new TextEncoder().encode(body.markdown).byteLength > MARKDOWN_MAX_BYTES) return docCap();
  // Moss interchange: a comments.json sidecar for the markdown's `%%m:` markers (comments.md §13).
  const sidecar = body.comments;
  if (sidecar !== undefined && (typeof sidecar !== 'object' || sidecar === null || Array.isArray(sidecar) || typeof body.markdown !== 'string')) {
    return json({ error: 'bad-request' }, 400, NO_STORE);
  }
  if (sidecar !== undefined && new TextEncoder().encode(JSON.stringify(sidecar)).byteLength > COMMENTS_SIDECAR_MAX_BYTES) return docCap();
  const db = createDb(env.DB);
  const folderId = typeof body.folderId === 'string' ? body.folderId : await ensureDefaultVault(db, userId);
  // Editors create in a shared folder or vault; the vault's owner owns the doc and created_by records who made it.
  const folder = await resolveFolderAccess(db, principal, folderId, shareTokenOf(request));
  if (!folder || folder.deleted) return notFound();
  if (!roleAtLeast(folder.role, 'editor')) {
    return json({ error: 'forbidden', message: 'You can view this folder but not add notes to it.' }, 403, NO_STORE);
  }
  // Only the owner of the vault the note lands in chooses its id.
  if (chosenId !== undefined && folder.ownerUserId !== userId) {
    return json({ error: 'forbidden', message: 'Only the owner can create a note under a chosen id.' }, 403, NO_STORE);
  }
  // The request an op id stands for: sent again with anything else, it is refused (op-reused).
  const opFingerprint = opId === undefined ? undefined : await sha256Hex(JSON.stringify([
    chosenId ?? null, body.folderId ?? null, body.title ?? null, body.markdown ?? null, body.titleLine === true, body.comments ?? null, body.intro === true,
  ]));
  // A create sent under an op id makes the same note id every time it is sent.
  const minted = opId === undefined ? undefined : await (await getServerByName(env.PrincipalDO, userId)).createOpDoc(opId, opFingerprint!, chosenId ?? null);
  if (minted === 'reused') return opReused();
  const docId = chosenId ?? minted;
  let title = typeof body.title === 'string' ? body.title.trim() : '';
  let markdown = typeof body.markdown === 'string' ? body.markdown : undefined;
  // `titleLine`: a leading `# Title` line is the note's name, not a body H1 (moss interchange, A§12).
  if (body.titleLine === true && markdown !== undefined) {
    const lifted = liftTitleLine(markdown, title || undefined);
    markdown = lifted.markdown;
    title = lifted.title ?? '';
  }
  const seed = (target: { id: string; folderId: string; ownerUserId: string }) => {
    const stub = getServerByName(env.DocDO, target.id);
    // `content`: the created revision's export, the base the CLI adopts a file against (A§17).
    return async () => (await stub).create({ folderId: target.folderId, ownerId: target.ownerUserId, ...(title ? { title } : {}),
      ...(markdown !== undefined ? { markdown } : {}), ...(opId !== undefined ? { opId, opFingerprint } : {}),
      // A new Sheet from "+ Note" opens with an empty line above its table (docs/design/sheet-page.md).
      ...(markdown !== undefined && body.intro === true ? { intro: true } : {}),
      ...(sidecar !== undefined ? { comments: sidecar as Record<string, unknown>, author: principal.id } : {}) });
  };
  if (docId !== undefined) {
    const resumed = await resumeCreate(env, db, request, principal, docId, opId, opFingerprint, seed);
    if (resumed) return resumed;
    // A chosen id with no row is used only when the note's own storage is empty too: nothing of an earlier note is taken.
    if (chosenId !== undefined) {
      const left = await (await getServerByName(env.DocDO, chosenId)).createState();
      if (left.state !== 'empty' || (left.opId && left.opId !== opId)) return idTaken();
    }
  }
  const actor = writeActor(principal, shareTokenOf(request))!;
  let doc: Awaited<ReturnType<typeof insertDoc>>;
  try {
    doc = await insertDoc(env, db, actor, { folderId, ownerUserId: folder.ownerUserId, createdBy: principal.id, actingUserId: userId, ...(docId ? { id: docId } : {}) });
  } catch (error) {
    // Another create took the id between the look and the insert: that create's note, as a resend would find it.
    if (docId !== undefined && /UNIQUE|PRIMARY KEY|constraint/i.test(String(error))) {
      return (await resumeCreate(env, db, request, principal, docId, opId, opFingerprint, seed)) ?? idTaken();
    }
    throw error;
  }
  if (doc === 'full') return noteCap();
  if (!doc) return refuseInsert(env, db, principal, actor, folderId);
  return seeded(env, db, doc, folder.role, seed({ id: doc.id, folderId, ownerUserId: folder.ownerUserId }));
}

/**
 * A create whose note id already has a row: null when there is none. The caller's own note, made under this op id, is
 * answered as it was first answered (`replayed`, with the created revision's export while the DocDO still holds it);
 * the caller's own note left unfinished is finished; anything else is 409 id-taken, in Trash too, and changes nothing.
 */
async function resumeCreate(env: DocsEnv, db: Db, request: Request, principal: Exclude<Principal, { type: 'anonymous' }>, docId: string,
  opId: string | undefined, opFingerprint: string | undefined, seed: (target: { id: string; folderId: string; ownerUserId: string }) => () => Promise<unknown>): Promise<Response | null> {
  const [row] = await db.select({ id: docs.id, folderId: docs.folderId, ownerUserId: docs.ownerUserId, createdBy: docs.createdBy, createdAt: docs.createdAt })
    .from(docs).where(eq(docs.id, docId));
  if (!row) return null;
  if (row.createdBy !== principal.id) return idTaken();
  const access = await resolveDocAccess(db, principal, docId, shareTokenOf(request));
  if (!access || access.deleted || !roleAtLeast(access.role, 'editor')) return idTaken();
  const stub = await getServerByName(env.DocDO, docId);
  const { state, opId: madeUnder, opFingerprint: madeAs } = await stub.createState();
  // Made under this op id: answered or finished only for the same request.
  if (madeUnder && madeUnder === opId && madeAs !== (opFingerprint ?? '')) return opReused();
  if (state === 'partial' && madeUnder && madeUnder !== opId) return idTaken();
  if (state === 'created') {
    if (opId === undefined || madeUnder !== opId) return idTaken();
    const made = await stub.createdUnder(opId, opFingerprint ?? '');
    if (!made) return idTaken();
    return json({ doc: await projectedDoc(db, docId), role: access.role, replayed: true, ...(made.content !== null ? { content: made.content } : {}) }, 201, NO_STORE);
  }
  const doc = { id: docId, folderId: row.folderId, title: '', filename: '', createdAt: row.createdAt, updatedAt: row.createdAt };
  return seeded(env, db, doc, access.role, seed({ id: docId, folderId: row.folderId, ownerUserId: row.ownerUserId }));
}

/**
 * GET /api/docs: every live doc a signed-in person or an agent can open, through the discovery closure lists use
 * (A§8), newest first. The CLI's `list` and its title-prefix references read it (T7.1). A share token alone lists nothing.
 */
async function listDocs(request: Request, env: DocsEnv): Promise<Response> {
  const principal = await resolvePrincipal(request, env);
  if (!principal || principal.type === 'anonymous') return unauthenticated();
  const db = createDb(env.DB);
  const folders = await accessibleFolders(db, principal);
  const vaultOfFolder = new Map(folders.map((folder) => [folder.id, folder.vaultId]));
  // `changedSince`: only docs whose content or comments changed at or after it (ms), for a client that keeps up; `next`
  // is the value to send next time. `commentsAt` is when a comment last changed, apart from updatedAt so a comment does
  // not make a note look edited. It runs CHANGED_SINCE_MARGIN_MS behind now, since either time is written a little
  // after the change it stamps; a client sees a doc again rather than miss it. A doc moved, shared or put in Trash
  // without an edit is not listed: a full listing finds those.
  const since = new URL(request.url).searchParams.get('changedSince');
  if (since !== null && !/^\d{1,15}$/.test(since)) return json({ error: 'bad-request', message: 'changedSince is a time in ms' }, 400, NO_STORE);
  const next = Date.now() - CHANGED_SINCE_MARGIN_MS;
  const rows = (await accessibleDocs(db, principal, folders, null, since === null ? null : Number(since))).map((doc) => ({
    id: doc.id, title: doc.title, filename: doc.filename, folderId: doc.folderId, vaultId: vaultOfFolder.get(doc.folderId) ?? null,
    role: doc.role, createdAt: doc.createdAt, updatedAt: doc.updatedAt, ...(doc.commentsAt !== null ? { commentsAt: doc.commentsAt } : {}),
  })).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  return json({ docs: rows, next }, 200, NO_STORE);
}

/** Duplicate content at one server snapshot; grants stay on the source and folder access is inherited. */
async function duplicateDoc(request: Request, env: DocsEnv, docId: string): Promise<Response> {
  const principal = await resolvePrincipal(request, env);
  if (!principal || principal.type === 'anonymous') return unauthenticated();
  const throttled = await takeCreateToken(env, principal);
  if (throttled) return throttled;
  const db = createDb(env.DB);
  const access = await resolveDocAccess(db, principal, docId, shareTokenOf(request));
  if (!access || access.deleted) return notFound();
  if (!roleAtLeast(access.role, 'editor')) return json({ error: 'forbidden' }, 403, NO_STORE);
  const [source] = await db.select({ folderId: docs.folderId }).from(docs).where(eq(docs.id, docId));
  if (!source) return notFound();
  const userId = principal.type === 'agent' ? principal.ownerUserId : principal.id;
  let folderId = source.folderId;
  let folder = await resolveFolderAccess(db, principal, folderId, shareTokenOf(request));
  // A direct document grant gives no right to create siblings in someone else's folder.
  if (!folder || folder.deleted || !roleAtLeast(folder.role, 'editor')) {
    folderId = await ensureDefaultVault(db, userId);
    folder = await resolveFolderAccess(db, principal, folderId);
  }
  if (!folder || folder.deleted || !roleAtLeast(folder.role, 'editor')) return notFound();
  // The copy's media enter the target vault through the same admission as an upload (A§16).
  const refused = await admitDuplicateMedia(request, env, principal, docId, folderId);
  if (refused) return refused;
  const original = await getServerByName(env.DocDO, docId);
  const snapshot = await original.snapshotForDuplicate();
  const title = `${snapshot.title.trim() || 'Untitled'} copy`;
  const actor = writeActor(principal, shareTokenOf(request))!;
  // The copy is made only while the caller still reads the source it snapshotted, media or none.
  const doc = await insertDoc(env, db, actor,
    { folderId, ownerUserId: folder.ownerUserId, createdBy: principal.id, actingUserId: userId, sourceDocId: docId });
  if (doc === 'full') return noteCap();
  if (!doc) {
    const still = await resolveDocAccess(db, principal, docId, shareTokenOf(request));
    return still && !still.deleted ? refuseInsert(env, db, principal, actor, folderId)
      : refuse(404, 'not-found', 'That note is no longer available, or you don’t have access to it.');
  }
  const owner = folder.ownerUserId;
  return seeded(env, db, doc, folder.role, async () => {
    // The copy's media are the source's own record, so it shows the same files wherever it lands (A§16), placed only
    // while the caller can still edit the copy.
    if (!(await copyMedia(env.DB, docId, doc.id, actor))) throw new Error('media-refused');
    const target = await getServerByName(env.DocDO, doc.id);
    await target.createFromSnapshot({ folderId, ownerId: owner, title }, snapshot.state, snapshot.payloads);
  });
}

/** The doc's listing fields and the caller's role, for a doc the workspace listing does not carry. */
async function readDoc(request: Request, env: DocsEnv, docId: string): Promise<Response> {
  const principal = await resolvePrincipal(request, env);
  if (!principal) return unauthenticated();
  const db = createDb(env.DB);
  const access = await resolveDocAccess(db, principal, docId, shareTokenOf(request));
  if (!access || access.deleted) return notFound();
  const [doc] = await db
    .select({ id: docs.id, folderId: docs.folderId, title: docs.title, createdAt: docs.createdAt, updatedAt: docs.updatedAt })
    .from(docs)
    .where(eq(docs.id, docId))
    .limit(1);
  if (!doc) return notFound();
  // A doc link's holder sees the note as its own root, as /api/workspace lists it, never the owner's folder id.
  const link = access.linkOnly ? await liveLink(db, shareTokenOf(request) ?? (principal.type === 'anonymous' ? principal.shareToken : null)) : null;
  if (link?.targetType === 'doc') doc.folderId = doc.id;
  return json({ doc, role: access.role }, 200, NO_STORE);
}

/** PATCH /api/docs/:id: `{title}` renames through the DocDO; `{folderId}` moves the note (folders.ts). */
async function patchDoc(request: Request, env: DocsEnv, docId: string): Promise<Response> {
  const body = await readJsonObject(request);
  if (body && 'folderId' in body && !('title' in body)) return moveDoc(request, env, docId, body.folderId);
  return renameDoc(request, env, docId, body);
}

/** Who renames, as the DocDO re-resolves a socket: a signed-in caller carries a link only when it lifted the role. */
function renameCaller(principal: Principal, liftingLink: string | null) {
  if (principal.type === 'anonymous') return { kind: 'anonymous' as const, principalId: principal.id, sessionId: null, shareToken: principal.shareToken };
  if (principal.type === 'agent') return { kind: 'agent' as const, principalId: principal.id, sessionId: null, shareToken: liftingLink };
  return { kind: 'user' as const, principalId: principal.id, sessionId: principal.sessionId, shareToken: liftingLink };
}

async function renameDoc(request: Request, env: DocsEnv, docId: string, body: Record<string, unknown> | null): Promise<Response> {
  const principal = await resolvePrincipal(request, env);
  if (!principal) return unauthenticated();
  const access = await resolveDocAccess(createDb(env.DB), principal, docId, shareTokenOf(request));
  if (!access || access.deleted) return notFound();
  if (!roleAtLeast(access.role, 'editor')) return json({ error: 'forbidden' }, 403, NO_STORE);
  if (!body || typeof body.title !== 'string') return json({ error: 'bad-request' }, 400, NO_STORE);
  try {
    // Per person, not per doc: a rename diffs caller text, so one person (and their agents) cannot spread a flood across docs.
    const principalDO = await getServerByName(env.PrincipalDO, actingUserId(principal) ?? principal.id);
    if (!(await principalDO.takeWriteToken())) {
      return json({ error: 'rate-limited' }, 429, { ...NO_STORE, 'retry-after': String(REST_WRITE_RATE.windowMs / 1000) });
    }
    const stub = await getServerByName(env.DocDO, docId);
    // The DocDO re-resolves this caller in the turn that writes, so a revocation or trash that commits meanwhile wins.
    await stub.renameTitle(body.title, renameCaller(principal, access.viaLink ? shareTokenOf(request) : null));
    return readDoc(request, env, docId);
  } catch (error) {
    const limit = docLimitOf(error);
    if (limit) return docCap(limit);
    if (renameRefusalOf(error)) return notFound();
    return json({ error: 'unavailable' }, 503, NO_STORE);
  }
}

/** GET /api/docs/:id/content: the doc as a `.md` file through the one converter (A§12), for any reader (T3.7). */
async function readContent(request: Request, env: DocsEnv, docId: string): Promise<Response> {
  const principal = await resolvePrincipal(request, env);
  if (!principal) return unauthenticated();
  const access = await resolveDocAccess(createDb(env.DB), principal, docId, shareTokenOf(request));
  if (!access || access.deleted) return notFound();
  // `?view=working` adds every valid open suggestion; the default is the clean body (docs/design/suggestions.md §4.7).
  const working = new URL(request.url).searchParams.get('view') === 'working';
  if (working) {
    // Metered before the DocDO is reached (I5); past its per-doc bound the DocDO answers null.
    const refused = await admitWorkingExport(request, env, principal);
    if (refused) return refused;
  }
  const stub = await getServerByName(env.DocDO, docId);
  // A clean export is what a pull holds, so the DocDO keeps it as a push base (A§17).
  const markdown = working ? await stub.exportWorking() : await stub.pullMarkdown();
  if (markdown === null) return workingRateLimited();
  return new Response(markdown, { status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8', ...NO_STORE } });
}

async function docInstance(request: Request, env: DocsEnv, docId: string): Promise<Response> {
  const principal = await resolvePrincipal(request, env);
  const access = principal ? await resolveDocAccess(createDb(env.DB), principal, docId) : null;
  if (access?.role !== 'owner') return notFound();
  // A raw stub: probeInstance never runs onStart, so the probe cannot wake what it measures.
  const stub = env.DocDO.get(env.DocDO.idFromName(docId));
  return json(await stub.probeInstance(), 200, NO_STORE);
}

const only = (method: string, request: Request, run: () => Promise<Response>): Promise<Response> =>
  request.method === method ? run() : Promise.resolve(json({ error: 'method-not-allowed' }, 405, { allow: method }));

export async function handleDocs(request: Request, env: DocsEnv): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === '/api/docs') {
    if (request.method === 'GET') return listDocs(request, env);
    return request.method === 'POST' ? createDoc(request, env) : json({ error: 'method-not-allowed' }, 405, { allow: 'GET, POST' });
  }
  const duplicate = /^\/api\/docs\/([^/]+)\/duplicate$/.exec(pathname);
  if (duplicate) return only('POST', request, () => duplicateDoc(request, env, duplicate[1]));
  const restore = /^\/api\/docs\/([^/]+)\/restore$/.exec(pathname);
  if (restore) return only('POST', request, () => restoreDoc(request, env, restore[1]));
  const doc = DOC.exec(pathname);
  if (doc) {
    if (request.method === 'PATCH') return patchDoc(request, env, doc[1]);
    if (request.method === 'DELETE') return trashDoc(request, env, doc[1]);
    return request.method === 'GET' ? readDoc(request, env, doc[1]) : json({ error: 'method-not-allowed' }, 405, { allow: 'GET, PATCH, DELETE' });
  }
  const members = MEMBERS.exec(pathname);
  if (members) return handleMembers(request, env, { type: 'doc', id: members[1] });
  const pending = INVITES.exec(pathname);
  if (pending) return handleInviteLinks(request, env, { type: 'doc', id: pending[1] });
  const links = LINKS.exec(pathname);
  if (links) return handleLinks(request, env, { type: 'doc', id: links[1] }, links[2] ?? null);
  const accessMatch = /^\/api\/docs\/([^/]+)\/access$/.exec(pathname);
  if (accessMatch) return only('GET', request, async () => {
    const principal = await resolvePrincipal(request, env);
    if (!principal) return unauthenticated();
    const access = await resolveDocAccess(createDb(env.DB), principal, accessMatch[1], shareTokenOf(request));
    return access ? json({ role: access.role, deleted: access.deleted }, 200, NO_STORE) : notFound();
  });
  const comments = COMMENTS.exec(pathname);
  if (comments) {
    if (request.method === 'GET') return listDocComments(request, env, comments[1]);
    return only('POST', request, () => createComment(request, env, comments[1]));
  }
  const resolve = RESOLVE.exec(pathname);
  if (resolve) return only('POST', request, () => resolveComment(request, env, resolve[1], resolve[2]));
  const reactions = REACTIONS.exec(pathname);
  if (reactions) return only('POST', request, () => reactComment(request, env, reactions[1], reactions[2]));
  const one = COMMENT.exec(pathname);
  if (one) {
    if (request.method === 'PATCH') return editComment(request, env, one[1], one[2]);
    if (request.method === 'DELETE') return deleteComment(request, env, one[1], one[2]);
    return json({ error: 'method-not-allowed' }, 405, { allow: 'PATCH, DELETE' });
  }
  const versions = VERSIONS_ROUTE.exec(pathname);
  if (versions) return handleVersions(request, env, versions);
  const removals = REMOVALS_ROUTE.exec(pathname);
  if (removals) return handleRemovals(request, env, removals);
  const listed = SUGGESTIONS_ROUTE.exec(pathname);
  if (listed) return listSuggestions(request, env, listed[1]);
  const suggestion = SUGGESTION_ROUTE.exec(pathname);
  if (suggestion) return handleSuggestion(request, env, suggestion[1], suggestion[2], suggestion[3] as 'preview' | 'accept' | 'reject' | 'withdraw');
  const pushed = PUSH_ROUTE.exec(pathname);
  if (pushed) return handlePush(request, env, pushed[1]);
  const moss = MOSS_ROUTE.exec(pathname);
  if (moss) return handleMossFiles(request, env, moss[1]);
  const content = CONTENT.exec(pathname);
  if (content) return only('GET', request, () => readContent(request, env, content[1]));
  const instance = INSTANCE.exec(pathname);
  if (instance) return only('GET', request, () => docInstance(request, env, instance[1]));
  return notFound();
}
