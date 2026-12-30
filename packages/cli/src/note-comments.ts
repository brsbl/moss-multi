// A note's comments both ways, for the notes sync (docs/design/comments.md §13). On the file side they are moss's own:
// comments.json beside the note and %%m: markers around each thread's words in its body, as today's Moss and its agents
// read them. On the server they are the doc's comment records. Each pass compares both sides with what they last agreed
// on (kept outside the notes folder), so a change goes one way once and never comes back as a change of the other side.
// Markers are only placed or taken out while the file's body is the doc's, from the server's own marker export; the
// words, title line and blank lines are never touched. A thread whose words are gone stays in comments.json, marked
// detached with the words it was on.
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { Api, CommentRow, CommentsView } from './api.ts';
import { CliError } from './errors.ts';
import { DIFF_DELETE, DIFF_EQUAL, makeDiff, xIndex } from '@sanity/diff-match-patch';
import { editMarkers, markerRanges, markerTokens, renderMarkers, type MarkerRange } from './moss-format.ts';
import type { SyncResult } from './sync.ts';
import { confined, readConfined, sha256Hex, writeConfined } from './workspace.ts';

export interface CommentsContext {
  /** The notes folder. */
  root: string;
  client: Api;
  /** Where the sync keeps its state, outside the notes folder; this step keeps <stateDir>/<docId>/comments.json. */
  stateDir: string;
  signal?: AbortSignal;
  /**
   * The sync's guarded write of the note file: false when the file is no longer `expectHash`, and then nothing was
   * written. A marker-only write is recorded as synced, so it is never pushed as an edit.
   */
  writeNote: (rel: string, bytes: Uint8Array, expectHash: string) => boolean;
}

export interface CommentsStep {
  results: SyncResult[];
}

type Source = 'user' | 'agent' | 'external';
type Entry = Record<string, unknown>;

/** What both sides can say about a comment, as they last agreed on it. */
interface Agreed {
  parentId: string | null;
  text: string;
  resolved: boolean;
}

interface State {
  agreed: Record<string, Agreed>;
  /** What was last reported for an id, so a comment that waits is reported once. */
  said: Record<string, string>;
  /** A file's comment the server could not take, by the note's hash then: sent again once the note changes. */
  tried: Record<string, string>;
  /** A thread the server's export holds no marker for (a picture in a table), by the export's hash then. */
  unplaced: Record<string, string>;
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const SIDECAR = 'comments.json';
const seconds = (ms: number) => Math.floor(ms / 1000);
const nowSeconds = () => Math.floor(Date.now() / 1000);
const same = (a: Agreed | undefined, b: Agreed | undefined) =>
  !!a && !!b && a.parentId === b.parentId && a.text === b.text && a.resolved === b.resolved;

/** A comments.json entry moss would read: text and both times; anything else is left alone, never synced. */
const usable = (entry: unknown): entry is Entry =>
  !!entry && typeof entry === 'object' && !Array.isArray(entry) && typeof (entry as Entry).text === 'string'
  && typeof (entry as Entry).createdAt === 'number' && typeof (entry as Entry).updatedAt === 'number';

const parentOf = (entry: Entry): string | null => (typeof entry.parentId === 'string' && entry.parentId ? entry.parentId : null);
const localAgreed = (entry: Entry): Agreed => {
  const parentId = parentOf(entry);
  return { parentId, text: entry.text as string, resolved: parentId === null && typeof entry.resolvedAt === 'number' };
};
const serverAgreed = (row: CommentRow): Agreed => ({ parentId: row.parentId, text: row.text, resolved: row.parentId === null && row.resolved });
const sourceOf = (row: CommentRow): Source => row.source ?? (row.author.type === 'agent' ? 'external' : 'user');

function statePath(stateDir: string, docId: string): string {
  if (!ID.test(docId)) throw new CliError(1, 'not a doc id: ' + docId);
  return join(stateDir, docId, SIDECAR);
}

function readState(stateDir: string, docId: string): State {
  try {
    const parsed = JSON.parse(readFileSync(statePath(stateDir, docId), 'utf8')) as Partial<State>;
    return { agreed: parsed.agreed ?? {}, said: parsed.said ?? {}, tried: parsed.tried ?? {}, unplaced: parsed.unplaced ?? {} };
  } catch {
    return { agreed: {}, said: {}, tried: {}, unplaced: {} };
  }
}

/** Written whole or not at all: a temporary file renamed over the old one. */
function writeState(stateDir: string, docId: string, state: State): void {
  const path = statePath(stateDir, docId);
  mkdirSync(dirname(path), { recursive: true });
  const temp = path + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(state) + '\n');
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * comments.json as written: today's Moss writes it compact with ids sorted, and that form is kept; a file in any other
 * form is written back with two-space indents, its order kept. Fields this step does not know stay as they are.
 */
function serialize(map: Record<string, Entry>, compact: boolean): string {
  if (!compact) return JSON.stringify(map, null, 2) + '\n';
  return JSON.stringify(Object.fromEntries(Object.keys(map).sort().map((id) => [id, map[id]])));
}

/** A new comments.json entry for a server comment, in moss's field order, with a picture's part after moss's fields. */
function entryFor(row: CommentRow): Entry {
  const entry: Entry = {
    text: row.text,
    createdAt: seconds(row.createdAt),
    updatedAt: seconds(row.updatedAt ?? row.createdAt),
    source: sourceOf(row),
  };
  if (row.parentId) entry.parentId = row.parentId;
  if (row.parentId === null && row.resolved) {
    entry.resolvedAt = row.resolvedAt ? seconds(row.resolvedAt) : nowSeconds();
    entry.resolvedBy = row.resolvedBy ?? 'user';
  }
  placeOf(entry, row);
  return entry;
}

/**
 * The fields only the server sets, which today's Moss ignores: the part of a picture a thread covers, the picture's
 * label and its file, and for a thread whose words are gone `detached` with the words it was on. True when the entry changed.
 */
function placeOf(entry: Entry, row: CommentRow): boolean {
  if (row.parentId !== null) return false;
  const before = JSON.stringify([entry.area, entry.pictureLabel, entry.picture, entry.detached, entry.quote]);
  if (row.area) entry.area = { x: row.area.x, y: row.area.y, w: row.area.w, h: row.area.h };
  if (typeof row.pictureLabel === 'string') entry.pictureLabel = row.pictureLabel;
  if (row.picture?.src) entry.picture = row.picture.src;
  if (row.status === 'orphaned') {
    entry.detached = true;
    if (row.quote) entry.quote = row.quote;
  } else if (row.status === 'anchored') {
    delete entry.detached;
  }
  return JSON.stringify([entry.area, entry.pictureLabel, entry.picture, entry.detached, entry.quote]) !== before;
}

/** The thread a comment is in: its root's id (itself for a root), following parentId through the map. */
function rootIn(map: Record<string, Entry>, id: string): string {
  let at = id;
  for (let hops = 0; hops < 64; hops += 1) {
    const parent = map[at] ? parentOf(map[at]!) : null;
    if (!parent) return at;
    at = parent;
  }
  return at;
}

/** Resolves or reopens a thread as moss does: on its root and every reply, each with a new updatedAt. */
function setResolved(map: Record<string, Entry>, rootId: string, row: CommentRow): void {
  const now = nowSeconds();
  for (const [id, entry] of Object.entries(map)) {
    if (!usable(entry) || rootIn(map, id) !== rootId) continue;
    if (row.resolved) {
      entry.resolvedAt = row.resolvedAt ? seconds(row.resolvedAt) : now;
      entry.resolvedBy = row.resolvedBy ?? 'user';
    } else {
      delete entry.resolvedAt;
      delete entry.resolvedBy;
    }
    entry.updatedAt = now;
  }
}

/** The file's clean body with the markers of `ids` only, in moss's form: what the server anchors a file's new threads from. */
function bodyWithMarkers(text: string, ids: ReadonlySet<string>): string {
  const { clean, tokens } = markerTokens(text);
  return renderMarkers(clean, markerRanges(tokens).filter((range) => ids.has(range.id)));
}

/**
 * Where the server's marker export puts each of `ids`, carried onto the file's clean body: the export may differ
 * from the body by the markup moss writes around a marker, never by words. A range none of whose text is left is dropped.
 */
function placedRanges(marked: string, clean: string, ids: ReadonlySet<string>): MarkerRange[] {
  const exported = markerTokens(marked, false);
  const wanted = markerRanges(exported.tokens).filter((range) => ids.has(range.id));
  if (exported.clean === clean) return wanted;
  const diffs = makeDiff(exported.clean, clean);
  const kept = (from: number, to: number) => {
    let at = 0;
    for (const [op, part] of diffs) {
      if (op !== DIFF_DELETE && op !== DIFF_EQUAL) continue;
      if (op === DIFF_EQUAL && at < to && at + part.length > from) return true;
      at += part.length;
    }
    return false;
  };
  return wanted.flatMap((range) => {
    const from = xIndex(diffs, range.from);
    const to = xIndex(diffs, range.to);
    return to > from && kept(range.from, range.to) ? [{ ...range, from, to }] : [];
  });
}

/** Whether `rel` is there at all inside the notes folder (a link or a path outside it is refused by confined). */
function present(root: string, rel: string): boolean {
  try {
    lstatSync(join(root, confined(root, rel)));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * One pass of a note's comments, after the body and media steps: the file's new comments, replies, resolves and
 * reopens go up; the server's come down into comments.json and the markers. Every write is guarded by the hash it
 * was read at, so anything edited meanwhile waits for the next pass.
 */
export async function noteComments(ctx: CommentsContext, docId: string, file: string): Promise<CommentsStep> {
  const { root, client } = ctx;
  const results: SyncResult[] = [];
  const sidecarRel = join(dirname(file), SIDECAR);
  const state = readState(ctx.stateDir, docId);
  const say = (id: string, action: SyncResult['action'], message: string) => {
    if (state.said[id] === message) return;
    state.said[id] = message;
    results.push({ docId, file: sidecarRel, action, message: 'comment ' + id + ': ' + message });
  };

  const noteBytes = readConfined(root, file);
  const noteHash = sha256Hex(noteBytes);
  const noteText = noteBytes.toString('utf8');
  const sidecarBytes = present(root, sidecarRel) ? readConfined(root, sidecarRel) : null;
  let local: Record<string, Entry> = {};
  let compact = true;
  if (sidecarBytes) {
    const text = sidecarBytes.toString('utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { results: [{ docId, file: sidecarRel, action: 'failed', message: sidecarRel + ' is not JSON, so its comments were left as they are' }] };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { results: [{ docId, file: sidecarRel, action: 'failed', message: sidecarRel + " is not moss's comments map, so it was left as it is" }] };
    }
    local = parsed as Record<string, Entry>;
    compact = serialize(local, true) === text;
  }
  const sidecarHash = sidecarBytes ? sha256Hex(sidecarBytes) : null;
  const note = markerTokens(noteText);
  const marked = new Set(note.tokens.flatMap((token) => token.ids));
  const ids = (map: Record<string, unknown>) => Object.keys(map).filter((id) => ID.test(id) && usable(map[id]));

  let view: CommentsView = await client.commentsView(docId);
  const inSync = () => view.contentHash !== undefined && sha256Hex(note.clean) === view.contentHash;
  let server = new Map(view.comments.map((row) => [row.id, row]));

  // Up: the file's new threads and replies, and its resolves, reopens and edits since the last agreement.
  const fresh = ids(local).filter((id) => !server.has(id) && !state.agreed[id]);
  const sendRoots = new Set<string>();
  const send: Record<string, Entry> = {};
  for (const id of fresh) {
    const entry = local[id]!;
    if (parentOf(entry)) continue;
    if (!marked.has(id)) {
      say(id, 'failed', 'it has no markers in the note, so it was not sent; wrap the words it is on in %%m:' + id + ':start%% and %%m:' + id + ':end%%');
      continue;
    }
    if (!inSync() || state.tried[id] === noteHash) continue;
    sendRoots.add(id);
    send[id] = entry;
  }
  for (const id of fresh) {
    const entry = local[id]!;
    if (!parentOf(entry) || state.tried[id] === noteHash) continue;
    // The server keeps one level of replies: a reply to a reply joins its thread.
    const thread = rootIn(local, id);
    if (server.get(thread)?.parentId === null || sendRoots.has(thread)) send[id] = { ...entry, parentId: thread };
  }
  let sent = false;
  if (Object.keys(send).length) {
    try {
      const imported = new Set(await client.importComments(docId, { comments: send, ...(sendRoots.size ? { markdown: bodyWithMarkers(noteText, sendRoots) } : {}) }));
      sent = imported.size > 0;
      for (const id of Object.keys(send)) {
        if (imported.has(id)) {
          state.agreed[id] = localAgreed(send[id]!);
          delete state.said[id];
          delete state.tried[id];
        } else {
          state.tried[id] = noteHash;
          say(id, 'failed', 'the server could not place it on its words, so it was not sent; it is tried again when the note changes');
        }
      }
    } catch (error) {
      if (error instanceof CliError && error.status === 429) throw error;
      results.push({ docId, file: sidecarRel, action: 'failed', message: 'new comments were not sent: ' + failure(error) });
    }
  }
  const held = new Set<string>();
  for (const id of ids(local)) {
    const row = server.get(id);
    const agreed = state.agreed[id];
    if (!row || !agreed) continue;
    const mine = localAgreed(local[id]!);
    if (same(mine, agreed) || !same(serverAgreed(row), agreed) || mine.parentId !== agreed.parentId) continue;
    try {
      if (mine.resolved !== agreed.resolved && mine.parentId === null) {
        await client.resolveComment(docId, id, mine.resolved);
        // Agreed as soon as it is done, so an edit that fails after it is not taken for a change on the server.
        state.agreed[id] = { ...agreed, resolved: mine.resolved };
      }
      if (mine.text !== agreed.text && mine.text.trim()) await client.editComment(docId, id, mine.text);
      state.agreed[id] = mine;
      sent = true;
    } catch (error) {
      if (error instanceof CliError && error.status === 429) throw error;
      const status = error instanceof CliError ? error.status : undefined;
      if (status === undefined || status >= 500) {
        // Not answered: the change waits for the next pass, and the server's version does not replace it meanwhile.
        held.add(id);
        continue;
      }
      // Refused (another person's comment): the server's stays, and comes back down below.
      say(id, 'failed', 'the change was not sent (' + failure(error) + "), so the server's version is kept");
      // Recorded as agreed, so the server's differing version reads as its change and wins below.
      state.agreed[id] = mine;
    }
  }
  if (sent) {
    view = await client.commentsView(docId);
    server = new Map(view.comments.map((row) => [row.id, row]));
  }

  // Down: the server's new comments, changes and deletes into comments.json, and its threads' markers.
  // What the server took this pass: kept even when the file changes before the pass can write what came down.
  const sentState = JSON.parse(JSON.stringify(state)) as State;
  const next: Record<string, Entry> = JSON.parse(JSON.stringify(local)) as Record<string, Entry>;
  let sidecarChanged = false;
  const wantMarkers = new Set<string>();
  const waiting = new Set<string>();
  for (const row of view.comments) {
    const id = row.id;
    if (!ID.test(id) || held.has(id)) continue;
    const entry = next[id];
    const agreed = state.agreed[id];
    const theirs = serverAgreed(row);
    if (!usable(entry)) {
      if (entry !== undefined) continue;
      // New on the server, or deleted here (only the server deletes a comment, so it comes back).
      if (row.parentId !== null && (!usable(next[row.parentId]) || waiting.has(row.parentId))) {
        waiting.add(id);
        continue;
      }
      if (row.parentId === null && row.status === 'anchored' && !marked.has(id)) {
        if (!inSync()) {
          waiting.add(id);
          continue;
        }
        wantMarkers.add(id);
      }
      next[id] = entryFor(row);
      sidecarChanged = true;
      state.agreed[id] = theirs;
      continue;
    }
    const mine = localAgreed(entry);
    if (!agreed) {
      state.agreed[id] = theirs;
    }
    const base = state.agreed[id]!;
    if (!same(theirs, base) || (!same(mine, theirs) && !same(mine, base))) {
      // The server changed it, or both did: the server's version wins.
      if (!same(mine, theirs)) {
        if (mine.text !== theirs.text) {
          entry.text = theirs.text;
          entry.updatedAt = seconds(row.updatedAt ?? Date.now());
        }
        if (mine.parentId !== theirs.parentId) {
          if (theirs.parentId) entry.parentId = theirs.parentId;
          else delete entry.parentId;
        }
        if (mine.resolved !== theirs.resolved && row.parentId === null) setResolved(next, id, row);
        sidecarChanged = true;
      }
      state.agreed[id] = theirs;
    }
    if (placeOf(entry, row)) sidecarChanged = true;
    if (row.parentId === null && row.status === 'anchored' && !marked.has(id) && inSync() && state.unplaced[id] !== view.contentHash) wantMarkers.add(id);
  }
  // A resolved thread's replies carry its resolution, as moss writes it, the ones that came down this pass included.
  for (const row of view.comments) {
    if (row.parentId !== null || !row.resolved || !usable(next[row.id])) continue;
    for (const [id, entry] of Object.entries(next)) {
      if (id === row.id || !usable(entry) || typeof entry.resolvedAt === 'number' || rootIn(next, id) !== row.id) continue;
      entry.resolvedAt = next[row.id]!.resolvedAt;
      entry.resolvedBy = next[row.id]!.resolvedBy;
      sidecarChanged = true;
    }
  }
  // Deleted on the server: the entry goes, and its markers once the body is the doc's. A thread the server holds
  // detached has lost its words, so markers left on what remains of them go too; its entry stays.
  const removeMarkers = new Set<string>();
  if (inSync()) for (const row of view.comments) if (row.parentId === null && row.status === 'orphaned' && marked.has(row.id)) removeMarkers.add(row.id);
  for (const id of Object.keys(state.agreed)) {
    if (server.has(id)) continue;
    if (usable(next[id])) {
      delete next[id];
      sidecarChanged = true;
    }
    if (marked.has(id)) {
      if (inSync()) removeMarkers.add(id);
    } else delete state.agreed[id];
    delete state.said[id];
    delete state.unplaced[id];
  }

  let inserts: MarkerRange[] = [];
  if (wantMarkers.size) {
    const withMarkers = await client.commentsView(docId, true);
    if (withMarkers.contentHash === view.contentHash && typeof withMarkers.marked === 'string') {
      inserts = placedRanges(withMarkers.marked, note.clean, wantMarkers);
      const placed = new Set(inserts.map((range) => range.id));
      // Not in the export (a picture in a table, which moss cannot mark): it stays in comments.json alone, with its picture.
      for (const id of wantMarkers) if (!placed.has(id)) state.unplaced[id] = view.contentHash!;
    } else if (withMarkers.contentHash === view.contentHash) {
      for (const id of wantMarkers) say(id, 'failed', 'its markers could not be placed in the note; it is in comments.json and stays on the server');
    }
  }

  if (sidecarChanged) {
    try {
      writeConfined(root, sidecarRel, Buffer.from(serialize(next, compact)), sidecarHash);
    } catch (error) {
      if (!(error instanceof CliError)) throw error;
      // Edited meanwhile: only what went up is recorded, and the next pass brings the rest down onto the new file.
      writeState(ctx.stateDir, docId, sentState);
      return { results: [...results, { docId, file: sidecarRel, action: 'failed', message: sidecarRel + ' changed during the sync; its comments sync on the next pass' }] };
    }
    results.push({ docId, file: sidecarRel, action: 'pulled' });
  }
  if (inserts.length || removeMarkers.size) {
    const text = editMarkers(noteText, inserts, removeMarkers);
    if (text !== noteText && ctx.writeNote(file, Buffer.from(text), noteHash)) {
      for (const id of removeMarkers) if (!server.has(id)) delete state.agreed[id];
      results.push({ docId, file, action: 'pulled', message: 'comment markers' });
    }
  }
  writeState(ctx.stateDir, docId, state);
  return { results };
}
