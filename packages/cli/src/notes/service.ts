// The notes sync: one folder of moss notes and the server, kept in step both ways, passage by passage.
//
// The rule. A file save is merged against the latest version the sync wrote or read. An agent's save is an ordinary
// edit: moves, rewording, splitting and tidying go straight through. One exception, the put-back: a change that puts
// a passage back exactly as it was before a recent edit by anyone. Then the recent words stay in the file and on the
// server, the file's version of that passage becomes one suggestion, and everything else in the save goes through.
// A move is not a removal. A file older than the last version both sides agreed on (a restored backup) makes every
// change a put-back. Repeat saves make no second suggestion. No note is ever held whole: a passage that cannot be
// written, or a change the server refuses, waits on its own and is listed; the rest keeps syncing. A note deleted or
// moved out on either side is reported and never brought back; the other side keeps its copy.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { PushResponse } from '@moss-multi/protocol/push';
import { parseMoss } from '../moss-format.ts';
import { checkRoot, mediaRefs } from '../workspace.ts';
import { type Forced, type Group, holdLines, type Hunk, type Known, lineDiff, locate, merge3, putBacks, type Region, replaceAt, toServer, viewOf, viewRanges } from './lines.ts';
import { ensureId, hashOf, isMossRel, metaId, mtimeOf, readRaw, readText, swapFile, Versions, walkNotes, withEndings } from './folder.ts';
import { RateLimited } from '../sync.ts';
import type { NotesRemote, RemoteDoc } from './remote.ts';
import { type Convert, writeBack, type WriteBackFault } from './write-back.ts';

/** How many of the latest texts the put-back check looks back over. */
export const RECENT = 30;
const WORDS = /[\p{L}\p{N}]+/gu;

export interface NoteState {
  /** The note's id: its meta.json id, and the doc's id on the server. */
  docId: string;
  rel: string;
  title?: string;
  /** When the server's copy was created: a new value means the copy was replaced. */
  epoch: number;
  agreedFile: string;
  agreedServer: string;
  agreedMtime: number;
  known: Known[];
  regions: Region[];
  regBase: string;
  putbacks: { id: string; sig: string }[];
  /** Put-backs no suggestion could hold, listed once each. */
  listed: { sig: string; comment: string | null }[];
  gone?: string;
  goneComment?: string | null;
  /** What the server listing last said, so an unchanged note costs no request. */
  seenUpdatedAt: number;
  seenTitle?: string;
  /** When the file and the server were last compared whole. */
  checkedAt: number;
  /** New pictures of a file save still waiting for the upload limit: the lines that use them wait with them. */
  heldPictures?: string[];
  /** Pictures whose transfer failed for a passing reason (the network, the server): tried again every pass. */
  mediaRetry?: string[];
  /** Pictures the server refused for good (too large, say), each with why: listed. */
  mediaRefused?: { name: string; why: string }[];
  /** A suggestion being made: kept before the request, so one a crash left without its answer is found, not doubled. */
  intent?: { sig: string; before: string[]; at: number };
}

/** Stops the pass where it is (the folder changed past what was confirmed; a test's kill). Never caught per note. */
export class Stop extends Error {}

/** The notes a meta.json id may tie a file to: those this sync made or re-attached to. */
export interface KnownIds {
  has(id: string): boolean;
  add(id: string): void;
  /** A meta.json the sync wrote, for undo. */
  created(metaRel: string): void;
}

/** Points inside a pass where a test may change either side, or stop the process. */
export type HookPoint = 'file-read' | 'before-write';

export interface Notice {
  docId: string;
  rel: string;
  kind: 'deleted' | 'missing' | 'both kept' | 'suggested' | 'answered' | 'repaired' | 'media';
  message: string;
}

/** One entry of the kept-both list: something that waits for her. */
export interface Waiting {
  docId: string;
  rel: string;
  what: 'passage' | 'put-back' | 'note' | 'picture';
  why: string;
  /** The suggestion that carries the file's version, when one can. */
  suggestion?: string | null;
  /** The comment in the app that lists it, if one was written. */
  comment?: string | null;
}

/** Faults a test plants to see that its checks catch them. */
export type Fault = '' | WriteBackFault | 'first-version' | 'no-put-back-guard' | 'stale-file';

/** The per-note step after the body and media, for comments.json and its markers (a seam another module fills). */
export interface NoteHookContext {
  root: string;
  stateDir: string;
  /** Writes rel when it still hashes to expectHash, keeping the earlier version first; false when it changed meanwhile. */
  writeNote(rel: string, bytes: Uint8Array, expectHash: string): boolean;
}
export type NoteHook = (ctx: NoteHookContext, docId: string, rel: string) => Promise<void>;

export interface NotesSyncOptions {
  root: string;
  stateDir: string;
  remote: NotesRemote;
  /** Which notes, by path inside root; every moss note when absent. */
  include?: (rel: string) => boolean;
  fault?: Fault;
  /** Writes the kept-both list's entries as comments in the app. */
  listInApp?: boolean;
  onWrite?: (rel: string) => void;
  /** The notes this sync made or re-attached to; kept in the state dir when absent. */
  known?: KnownIds;
  /** Before the first copy is complete: the notes and pictures she confirmed may go up; anything else stops the sync. */
  confirmed?: Set<string> | null;
  /** Test only: called at each point inside a pass. */
  hook?: (point: HookPoint, rel: string) => void;
}

const sig = (g: Group) => g.kind + ':' + g.m.join('\n') + '\u0000' + g.t.join('\n');
const excerpt = (lines: string[], max = 400) => {
  const text = lines.join('\n').trim();
  return text.length > max ? text.slice(0, max) + '…' : text;
};

export class NotesSync {
  readonly root: string;
  readonly stateDir: string;
  remote: NotesRemote;
  include: (rel: string) => boolean;
  readonly fault: Fault;
  readonly listInApp: boolean;
  readonly versions: Versions;
  notes = new Map<string, NoteState>();
  notices: Notice[] = [];
  /** Changes the server refused, each with its reason (no note text). */
  refusals: string[] = [];
  writes = 0;
  made = 0;
  onWrite?: (rel: string) => void;
  readonly known: KnownIds;
  readonly confirmed: Set<string> | null;
  readonly hook?: (point: HookPoint, rel: string) => void;
  /** New notes that could not be copied up, by path, with why: listed, and tried again each pass. */
  unsynced = new Map<string, string>();
  /**
   * Before a file save of a note on the server goes up: uploads the pictures it newly references, and answers those
   * still waiting for the upload limit (the service sets it).
   */
  picturesFirst?: (st: NoteState, newNames: Set<string>) => Promise<Set<string>>;
  #docs: Map<string, RemoteDoc> | null = null;
  readonly convert: Convert;

  constructor(options: NotesSyncOptions) {
    this.root = options.root;
    this.stateDir = options.stateDir;
    this.remote = options.remote;
    this.include = options.include ?? (() => true);
    this.fault = options.fault ?? '';
    this.listInApp = options.listInApp ?? true;
    this.onWrite = options.onWrite;
    this.confirmed = options.confirmed ?? null;
    this.hook = options.hook;
    this.known = options.known ?? fileIds(join(this.stateDir, 'ids.json'));
    this.convert = (file, moss) => this.remote.convert(file, moss);
    this.versions = new Versions(this.stateDir);
    mkdirSync(join(this.stateDir, 'notes'), { recursive: true });
    try {
      this.unsynced = new Map(JSON.parse(readFileSync(join(this.stateDir, 'unsynced.json'), 'utf8')) as [string, string][]);
    } catch {
      // None listed.
    }
    for (const name of readdirSync(join(this.stateDir, 'notes'))) {
      if (!name.endsWith('.json')) continue;
      try {
        const st = JSON.parse(readFileSync(join(this.stateDir, 'notes', name), 'utf8')) as NoteState;
        this.notes.set(st.docId, st);
      } catch {
        // A state file that does not parse is lost state: the note re-attaches by id.
      }
    }
  }

  save(st: NoteState): void {
    st.known = st.known.slice(-(RECENT + 1));
    writeFileSync(join(this.stateDir, 'notes', st.docId + '.json'), JSON.stringify(st));
  }

  /** Forgets a note: its entry is cleared and nothing syncs it any more. */
  forget(st: NoteState): void {
    this.notes.delete(st.docId);
    rmSync(join(this.stateDir, 'notes', st.docId + '.json'), { force: true });
  }

  notice(st: NoteState, kind: Notice['kind'], message: string): void {
    this.notices.push({ docId: st.docId, rel: st.rel, kind, message });
    if (this.notices.length > 1000) this.notices.splice(0, this.notices.length - 1000);
  }

  read(rel: string): string {
    const text = readText(this.root, rel);
    this.hook?.('file-read', rel);
    return text;
  }

  /** Whether the first copy of the folder is complete. */
  get copied(): boolean {
    return existsSync(join(this.stateDir, 'first-copy.json'));
  }

  /** Before the first copy is complete, only what she confirmed goes up: anything else stops the sync. */
  checkConfirmed(rel: string): void {
    if (this.confirmed && !this.copied && !this.confirmed.has(rel)) {
      throw new Stop(rel + ' is not in the list you confirmed, so the first copy stopped before sending it. Run moss-multi notes dry-run and confirm the new list to go on');
    }
  }

  /** The live notes on the server, read once per pass. */
  async docs(fresh = false): Promise<Map<string, RemoteDoc>> {
    if (fresh || !this.#docs) this.#docs = await this.remote.docs();
    return this.#docs;
  }

  /** Every moss note in the folder by id; a note without meta.json gets one. Other .md files are left alone. */
  scan(): Map<string, string> {
    this.sameRoot();
    const out = new Map<string, string>();
    for (const rel of walkNotes(this.root)) {
      if (!isMossRel(rel) || !this.include(rel)) continue;
      let id: string | null;
      try {
        id = metaId(this.root, rel) ?? ensureId(this.root, rel, (metaRel) => this.known.created(metaRel));
      } catch {
        // A note under a link, or one moss's names do not allow: not synced.
        continue;
      }
      if (id && !out.has(id)) out.set(id, rel);
    }
    // Checked again after: a folder replaced while it was read would make its notes look gone.
    this.sameRoot();
    return out;
  }

  /** A folder moved or replaced by a copy (a restore, another sync tool) stops the sync; no note is taken as gone. */
  sameRoot(): void {
    try {
      checkRoot(this.root);
    } catch (error) {
      throw new Stop((error instanceof Error ? error.message : String(error)) + '. The notes are not taken as deleted; start the sync again to go on with the folder now there');
    }
  }

  fresh(docId: string, rel: string, F: string, S: string, doc: RemoteDoc | undefined): NoteState {
    return {
      docId, rel, title: parseMoss(F).title, epoch: doc?.createdAt ?? 0, agreedFile: F, agreedServer: S, agreedMtime: mtimeOf(this.root, rel),
      known: [{ file: F, server: S, from: 'adopt' }], regions: [], regBase: S, putbacks: [], listed: [], seenUpdatedAt: doc?.updatedAt ?? 0,
      seenTitle: doc?.title, checkedAt: Date.now(),
    };
  }

  /** The first copy: the note is created on the server under its meta.json id, with its comments.json. */
  async adopt(rel: string, docId: string): Promise<NoteState> {
    const F = this.read(rel);
    const side = join(this.root, dirname(rel), 'comments.json');
    let comments: Record<string, unknown> | undefined;
    try {
      const parsed = existsSync(side) ? (JSON.parse(readFileSync(side, 'utf8')) as unknown) : undefined;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) comments = parsed as Record<string, unknown>;
    } catch {
      // A sidecar that does not parse brings no comments.
    }
    this.known.add(docId);
    const S = await this.remote.create(docId, { markdown: F, ...(comments ? { comments } : {}) });
    const doc = (await this.docs(true)).get(docId);
    const st = this.fresh(docId, rel, F, S, doc);
    this.notes.set(docId, st);
    if ((await this.convert(F, true)) !== S) await this.keepBoth(st, 'the note would not come back the same at first copy');
    this.save(st);
    return st;
  }

  /** A note whose state was lost but whose copy is on the server: re-attached by id, both kept where they differ. */
  async reattach(rel: string, docId: string, S: string): Promise<NoteState> {
    const F = this.read(rel);
    const doc = (await this.docs()).get(docId);
    const st = this.fresh(docId, rel, F, S, doc);
    this.notes.set(docId, st);
    if (doc && st.title !== undefined && doc.title !== st.title) this.notice(st, 'both kept', 'the titles differ; each side keeps its own');
    if ((await this.convert(F, true)) !== S) await this.keepBoth(st, 'the sync lost its state and the two versions differ');
    this.save(st);
    return st;
  }

  /** Whether a note needs no look this pass: its file, its listing and what waits are all as last seen. */
  unchanged(st: NoteState, doc: RemoteDoc | undefined): boolean {
    if (!doc || st.putbacks.length || st.mediaRetry?.length || st.regions.some((r) => r.id || r.comment)) return false;
    if (doc.updatedAt !== st.seenUpdatedAt || doc.title !== st.seenTitle || (st.epoch && doc.createdAt !== st.epoch)) return false;
    try {
      return this.read(st.rel) === st.agreedFile;
    } catch {
      return false;
    }
  }

  /**
   * One pass over the folder: new notes are copied up, moved notes re-attach, gone notes are reported. quick: a note
   * whose file, listing and waiting items are as last seen is not read from the server. Answers the notes it synced.
   */
  async round(quick = false): Promise<NoteState[]> {
    const synced: NoteState[] = [];
    const files = this.scan();
    const docs = await this.docs(true);
    for (const st of [...this.notes.values()]) {
      const rel = files.get(st.docId);
      if (!rel) {
        if (!st.gone) {
          st.gone = 'gone from the Mac';
          this.notice(st, 'deleted', 'deleted or moved out of the folder on the Mac; the copy in the app is kept and nothing syncs it any more');
          await this.listNote(st, 'This note was deleted or moved out of the synced folder on the Mac. This copy is kept, and nothing syncs it any more. Resolve this comment to clear it from the list.');
          this.save(st);
        } else await this.checkGone(st);
        continue;
      }
      const moved = rel !== st.rel;
      if (moved) st.rel = rel;
      if (quick && !moved && this.unchanged(st, docs.get(st.docId))) continue;
      try {
        await this.syncNote(st, docs.get(st.docId) ?? null);
        synced.push(st);
      } catch (error) {
        if (error instanceof Stop || error instanceof RateLimited) throw error;
        this.notice(st, 'both kept', 'this note did not sync this pass (' + (error instanceof Error ? error.message : String(error)) + '); it is tried again');
      }
    }
    this.unsynced.clear();
    for (const [docId, rel] of files) {
      if (this.notes.has(docId)) continue;
      // Each new note by itself: one that fails is listed, and the others go on.
      try {
        if (docs.has(docId) && !this.known.has(docId)) {
          this.unsynced.set(rel, 'its meta.json names a note in the app this sync did not make, so it is not tied to it');
          continue;
        }
        this.checkConfirmed(rel);
        const S = docs.has(docId) ? await this.remote.export(docId) : null;
        synced.push(S !== null ? await this.reattach(rel, docId, S) : await this.adopt(rel, docId));
      } catch (error) {
        if (error instanceof Stop || error instanceof RateLimited) throw error;
        this.unsynced.set(rel, 'it could not be copied to the app (' + (error instanceof Error ? error.message : String(error)) + '); it is tried again each pass');
      }
    }
    writeFileSync(join(this.stateDir, 'unsynced.json'), JSON.stringify([...this.unsynced]));
    return synced;
  }

  /** A gone note's entry, resolved in the app: forgotten. */
  async checkGone(st: NoteState): Promise<void> {
    if (!st.goneComment) return;
    const row = (await this.remote.comments(st.docId)).find((c) => c.id === st.goneComment);
    if (!row || row.resolved) this.forget(st);
  }

  view(st: NoteState, S: string): string | null {
    const r = locate(st.regBase, st.regions, S);
    return r ? viewOf(S, r) : null;
  }

  async syncNote(st: NoteState, doc?: RemoteDoc | null): Promise<void> {
    if (st.gone) return;
    // The file at this path must still be this note: a note moved and another made at its old path is not this one.
    if (!this.ownsPath(st)) {
      const rel = this.scan().get(st.docId);
      if (!rel) return;
      st.rel = rel;
    }
    if (st.intent) {
      // A suggestion was being made when the sync stopped: one that landed is withdrawn, and made again once below.
      const made = await this.remote.madeSince(st.docId, new Set(st.intent.before), st.intent.at);
      for (const sid of made) await this.remote.withdraw(st.docId, sid);
      st.intent = undefined;
      this.save(st);
    }
    if (doc === undefined) doc = (await this.docs(true)).get(st.docId) ?? null;
    const S0 = doc ? await this.remote.export(st.docId) : null;
    if (!doc || S0 === null) {
      st.gone = 'deleted from the app';
      this.notice(st, 'deleted', 'deleted from the app, or no longer there; the file is kept and nothing syncs it any more');
      this.save(st);
      return;
    }
    const S = S0;
    st.seenUpdatedAt = doc.updatedAt;
    if (doc.createdAt && st.epoch && doc.createdAt !== st.epoch) {
      st.epoch = doc.createdAt;
      if (S !== st.regBase) {
        await this.keepBoth(st, 'the copy in the app was replaced');
        this.save(st);
        return;
      }
    }
    st.epoch ||= doc.createdAt;
    // Her answers to the sync's suggestions, and to its entries in the list.
    if (st.putbacks.length || st.regions.some((r) => r.id)) {
      const open = await this.remote.open(st.docId);
      st.putbacks = st.putbacks.filter((p) => open.has(p.id));
      const answered = st.regions.filter((r) => r.id && !open.has(r.id));
      if (answered.length) {
        for (const r of answered) {
          this.notice(st, 'answered', 'a suggestion was answered');
          if (r.comment) await this.remote.resolveComment(st.docId, r.comment);
        }
        // Accepted: the server has the file's words; rejected: the server's words go to the file.
        await this.dropRegions(st, answered, S);
      }
    }
    if (this.listInApp && st.regions.some((r) => r.comment)) {
      const rows = new Map((await this.remote.comments(st.docId)).map((c) => [c.id, c]));
      const resolved = st.regions.filter((r) => r.comment && (!rows.has(r.comment) || rows.get(r.comment)!.resolved));
      for (const r of resolved) {
        if (r.id) await this.remote.withdraw(st.docId, r.id);
        this.notice(st, 'answered', 'resolved in the app: the version there goes to the file');
      }
      if (resolved.length) await this.dropRegions(st, resolved, S);
    }
    const regions = locate(st.regBase, st.regions, S);
    if (!regions) {
      await this.reKeep(st, S, st.regions);
      this.save(st);
      return;
    }
    st.regions = regions;
    st.regBase = S;
    const V = viewOf(S, regions);
    let F = this.read(st.rel);
    st.heldPictures = undefined;
    if (F !== st.agreedFile && this.picturesFirst) {
      // Pictures before the words that use them: a line naming one still waiting for the upload limit waits too.
      const before = new Set(mediaRefs(st.agreedFile).map((r) => r.name));
      const added = new Set(mediaRefs(F).map((r) => r.name).filter((n) => !before.has(n)));
      if (added.size) {
        const waiting = await this.picturesFirst(st, added);
        F = this.read(st.rel);
        if (waiting.size) {
          st.heldPictures = [...waiting];
          F = holdLines(st.agreedFile, F, (line) => mediaRefs(line).some((r) => waiting.has(r.name)));
        }
      }
    }
    if (F !== st.agreedFile) await this.fileToServer(st, F, V);
    else if (V !== st.agreedServer) await this.serverToFile(st, V);
    const title = doc.title;
    if (st.title !== undefined && title && title !== st.seenTitle && title !== st.title) this.titleToFile(st, title);
    st.seenTitle = title;
    this.save(st);
  }

  /** Regions that no longer wait: the server's text stands there, and goes to the file. */
  async dropRegions(st: NoteState, gone: Region[], S: string): Promise<void> {
    const keep = st.regions.filter((r) => !gone.includes(r));
    const loc = locate(st.regBase, keep, S);
    if (!loc) {
      st.regions = keep;
      await this.reKeep(st, S, keep);
      return;
    }
    st.regions = loc;
    st.regBase = S;
  }

  /** The server changed a passage the file keeps its own way: the passage is decided again, with one fresh suggestion. */
  async reKeep(st: NoteState, S: string, regions: Region[]): Promise<void> {
    const B = st.regBase;
    const F = this.read(st.rel);
    const X = await this.convert(F, true);
    for (const r of regions) await this.closeOrKeep(st, r, X);
    const forced: Forced[] = regions.map((r) => ({ a0: r.at, a1: r.at + r.len, kind: 'clash' }));
    st.regions = [];
    st.regBase = S;
    if (X !== viewOf(B, regions)) {
      await this.keepBoth(st, 'both sides changed a passage that was waiting');
      return;
    }
    await this.settle(st, F, B, X, forced, 'the app changed a passage that was waiting');
  }

  /**
   * A waiting passage decided again: its entry is closed, unless the file no longer holds every word of the version
   * it carries (an old save over it). Then it stays open for her, so those words are never lost.
   */
  async closeOrKeep(st: NoteState, r: Region, X: string): Promise<void> {
    const have = new Set(X.match(WORDS) ?? []);
    const dropped = (r.file.join('\n').match(WORDS) ?? []).some((w) => !have.has(w));
    if (dropped && r.id) st.putbacks.push({ id: r.id, sig: 'kept:' + r.id });
    else if (dropped && r.comment) st.listed.push({ sig: 'kept:' + r.comment, comment: r.comment });
    else await this.closeEntry(st, r);
  }

  async closeEntry(st: NoteState, r: Region): Promise<void> {
    if (r.id) await this.remote.withdraw(st.docId, r.id);
    if (r.comment) await this.remote.resolveComment(st.docId, r.comment);
  }

  /** Nothing to go on (first copy, lost state, a replaced copy): every passage that differs is kept both ways. */
  async keepBoth(st: NoteState, why: string): Promise<void> {
    const S = (await this.remote.export(st.docId)) ?? st.regBase;
    const F = this.read(st.rel);
    const X = await this.convert(F, true);
    for (const r of st.regions) await this.closeOrKeep(st, r, X);
    st.regions = [];
    st.regBase = S;
    const forced: Forced[] = lineDiff(S.split('\n'), X.split('\n')).hunks.map((h) => ({ a0: h.a0, a1: h.a1, kind: 'clash' }));
    await this.settle(st, F, S, X, forced, why);
  }

  async fileToServer(st: NoteState, F: string, V: string): Promise<void> {
    const base = this.fault === 'first-version' ? st.known[0]! : st.known[st.known.length - 1]!;
    // The file's earlier version, as the sync last had it: an old save over her words leaves them here.
    this.versions.save(st.docId, withEndings(st.agreedFile, this.raw(st.rel)));
    const X = await this.convert(F, true);
    const mtime = mtimeOf(this.root, st.rel);
    const title = parseMoss(F).title;
    const earlier = new Set(st.known.slice(0, -1).map((k) => parseMoss(k.file).title));
    if (st.title !== undefined && title && title !== st.title && earlier.has(title) && !st.listed.some((p) => p.sig === 'title:' + title)) {
      // An old save that puts back an earlier title: the recent title stays, and the file's is listed for her.
      const msg = 'the file puts back an earlier title, "' + title + '"; the note keeps "' + st.title + '"';
      this.notice(st, 'both kept', msg);
      st.listed.push({ sig: 'title:' + title, comment: await this.listNote(st, msg + '. Rename the note here if you want the earlier title.') });
    } else if (st.title !== undefined && title && title !== st.title && !earlier.has(title)) {
      const doc = (await this.docs()).get(st.docId);
      if (!doc || doc.title === st.title || doc.title === st.seenTitle) {
        await this.remote.rename(st.docId, title);
        st.title = title;
        st.seenTitle = title;
      } else this.notice(st, 'both kept', 'both sides renamed the note; each keeps its own name');
    }
    if (X === base.server) {
      st.known.push({ file: F, server: X, from: 'file' });
      st.agreedFile = F;
      st.agreedMtime = mtime;
      if (V !== X) await this.serverToFile(st, V);
      return;
    }
    // A file older than the last version both agreed on (a backup): every change in it is hers to decide.
    const restored = mtime < st.agreedMtime - 1000;
    const fh = lineDiff(base.server.split('\n'), X.split('\n')).hunks;
    const vr = viewRanges(st.regions);
    if (vr.some((r) => fh.some((h) => (h.a0 < r.a1 && r.a0 < h.a1) || (r.a0 === r.a1 && h.a0 <= r.a1 && r.a0 <= h.a1)))) {
      // The file changed a passage that waits: decided again against the last version both agreed on, with the app's
      // own lines in the waiting passages. Her edits elsewhere since then go through; in each waiting passage the app
      // keeps its own, and the file's version is suggested again.
      const agreed = agreedServerSide(base.server, V, st.regBase, st.regions);
      if (!agreed) {
        await this.keepBoth(st, 'the file changed a passage that was waiting');
        return;
      }
      // Elsewhere in the save, an old save's put-backs are found as in any save: the newer words stay.
      const back = this.fault === 'no-put-back-guard' ? [] : putBacks(st.known, agreed.B, X, RECENT)
        .filter((p) => !agreed.forced.some((f) => p.a0 < f.a1 && f.a0 < p.a1));
      for (const r of st.regions) await this.closeOrKeep(st, r, X);
      st.regions = [];
      await this.settle(st, F, agreed.B, X, [...agreed.forced, ...back], 'the file changed a passage that was waiting');
      return;
    }
    let forced: Forced[];
    if (restored) forced = fh.map((h) => ({ a0: h.a0, a1: h.a1, kind: 'putback' }));
    else if (this.fault === 'no-put-back-guard') forced = [];
    else forced = putBacks(st.known, base.server, X, RECENT);
    await this.settle(st, F, base.server, X, forced,
      restored ? 'the file is older than the last version both sides agreed on' : 'a change puts back what was there before a recent edit');
  }

  /**
   * One decision for a file save. B: the last agreed text (view); X: the file's now; the server's text is read here.
   * Ordinary edits go through both ways; each decided group keeps her version on the server and in the file
   * (put-back), or each side's own (clash), and becomes one suggestion of the file's version.
   */
  async settle(st: NoteState, F: string, B: string, X: string, forced: Forced[], why: string): Promise<void> {
    // The server is never rolled back: when it changed while the save went up (her edit, or part of this one), the
    // save is merged again from its fresh text; when it refuses the save as a whole, it goes change by change, and a
    // change it refuses waits as a passage, each side keeping its own.
    let S = (await this.remote.export(st.docId)) ?? st.regBase;
    let base = st.regBase;
    let regs = locate(base, st.regions, S);
    base = S;
    const again = 'the app changed while the sync wrote this save; it is merged again on the next pass';
    let M: string;
    let groups: Group[];
    let Mx: string;
    const refused: Group[] = [];
    for (let attempt = 0; ; attempt++) {
      if (!regs) {
        this.notice(st, 'both kept', again);
        return;
      }
      const Vn = viewOf(S, regs);
      ({ M, groups } = merge3(B, Vn, X, forced));

      Mx = M;
      if (M === Vn) break;
      const v = await this.remote.push(st.docId, Vn, M);
      if (v.ok && !(v.mode === 'edit' && v.failedHunks.length)) break;
      const now = (await this.remote.export(st.docId)) ?? S;
      if (now !== S) {
        if (attempt >= 4) {
          this.notice(st, 'both kept', again);
          return;
        }
        regs = locate(base, regs, now);
        base = now;
        S = now;
        continue;
      }
      let have = Vn;
      const Vl = Vn.split('\n');
      const Ml = M.split('\n');
      for (const h of lineDiff(Vl, Ml).hunks.reverse()) {
        const next = replaceAt(have, h.a0, h.a1 - h.a0, Ml.slice(h.b0, h.b1));
        const w = await this.remote.push(st.docId, have, next);
        const got = (await this.remote.export(st.docId)) ?? S;
        const lr = locate(base, regs, got);
        if (lr && viewOf(got, lr) === next && w.ok && !(w.mode === 'edit' && w.failedHunks.length)) {
          have = next;
          regs = lr;
          base = got;
          S = got;
        } else if (lr && viewOf(got, lr) === have && got === S) {
          refused.push({ at: h.a0, len: h.a1 - h.a0, m: Vl.slice(h.a0, h.a1), t: Ml.slice(h.b0, h.b1), kind: 'clash' });
          this.refusals.push(refusalOf(w));
        } else {
          this.notice(st, 'both kept', again);
          return;
        }
      }
      Mx = have;
      break;
    }
    const S2 = (await this.remote.export(st.docId)) ?? S;
    const r2 = locate(base, regs, S2);
    if (!r2 || viewOf(S2, r2) !== Mx) {
      this.notice(st, 'both kept', 'the save reached a passage that was waiting; it is tried again on the next pass');
      return;
    }
    st.regions = r2;
    st.regBase = S2;
    const refusedWhy = 'the server would not take this change; each side keeps its own until you choose';
    let T = Mx;
    for (const g of [...refused].sort((a, b) => b.at - a.at)) {
      const at = toServer(st.regions, g.at);
      const r: Region = { at, len: g.len, file: g.t, id: null, why: refusedWhy };
      st.regions.push(r);
      this.notice(st, 'both kept', refusedWhy);
      T = replaceAt(T, g.at, g.len, g.t);
    }
    // Each decided group: one suggestion of the file's version, unless the same one is already open or listed.
    const S2l = S2;
    for (const g of [...groups].sort((a, b) => b.at - a.at)) {
      if (refused.some((x) => x.at < g.at + g.len && g.at < x.at + Math.max(1, x.len))) continue;
      const at = toServer(st.regions, g.at);
      const key = sig(g);
      if (g.kind === 'putback' && (st.putbacks.some((p) => p.sig === key) || st.listed.some((p) => p.sig === key))) continue;
      st.intent = { sig: key, before: [...(await this.remote.open(st.docId))], at: Date.now() };
      this.save(st);
      const s = await this.remote.suggest(st.docId, S2l, replaceAt(S2l, at, g.len, g.t));
      st.intent = undefined;
      if (s.id) this.made++;
      const msg = (g.kind === 'putback' ? why + '. The recent words are kept' : 'both sides changed the same passage. Each side keeps its own')
        + (s.id ? '; the other version is a suggestion in the app' : '; a suggestion cannot hold this (' + s.why + '), so it is listed');
      this.notice(st, s.id ? 'suggested' : 'both kept', msg);
      if (g.kind === 'putback') {
        if (s.id) st.putbacks.push({ id: s.id, sig: key });
        else st.listed.push({ sig: key, comment: await this.listPassage(st, S2l.split('\n').slice(at, at + g.len), g.t, msg) });
      } else {
        st.regions.push({ at, len: g.len, file: g.t, id: s.id, why: msg, comment: s.id ? null : await this.listPassage(st, S2l.split('\n').slice(at, at + g.len), g.t, msg) });
        T = replaceAt(T, g.at, g.len, g.t);
      }
    }
    for (const r of st.regions) {
      if (r.why === refusedWhy && r.comment === undefined) r.comment = await this.listPassage(st, S2l.split('\n').slice(r.at, r.at + r.len), r.file, refusedWhy);
    }
    // The file: the server's ordinary changes, her words back where an edit put back older text; its own version
    // where both changed.
    st.known.push({ file: F, server: X, from: 'file' });
    st.agreedFile = F;
    st.agreedServer = X;
    st.agreedMtime = mtimeOf(this.root, st.rel);
    if (T !== X) await this.serverToFile(st, T);
  }

  titleToFile(st: NoteState, title: string): boolean {
    const F = st.agreedFile;
    const line = '# ' + st.title;
    const L = F.split('\n');
    const i = L.indexOf(line);
    if (i < 0 || L.indexOf(line, i + 1) >= 0) {
      this.notice(st, 'both kept', 'the title line could not be found to rename it');
      st.title = title;
      return false;
    }
    L[i] = '# ' + title;
    const F2 = L.join('\n');
    if (!this.writeFile(st, F, F2)) return false;
    st.title = title;
    st.known.push({ file: F2, server: st.agreedServer, from: 'server' });
    st.agreedFile = F2;
    return true;
  }

  /** Writes the server's changes into the file, passage by passage; a passage that cannot be written waits on its own. */
  async serverToFile(st: NoteState, V: string): Promise<void> {

    const fault = this.fault === 'cut-neighbours' || this.fault === 'extra-line' ? this.fault : '';
    const wb = await writeBack(st.agreedFile, st.agreedServer, V, true, this.convert, fault);
    if (wb.ok) {
      if (this.fault !== 'stale-file' && !this.writeFile(st, st.agreedFile, wb.file)) return;
      st.known.push({ file: wb.file, server: V, from: 'server' });
      if (this.fault !== 'stale-file') st.agreedFile = wb.file;
      st.agreedServer = V;
      return;
    }
    // Each changed passage on its own; those that fail stay as the file has them and are listed.
    const A = st.agreedServer.split('\n');
    const Bv = V.split('\n');
    let file = st.agreedFile;
    let have = st.agreedServer;
    const kept: { h: Hunk; reason: string }[] = [];
    for (const h of [...lineDiff(A, Bv).hunks].reverse()) {
      const partial = replaceAt(have, h.a0, h.a1 - h.a0, Bv.slice(h.b0, h.b1));
      const w = await writeBack(file, have, partial, true, this.convert, fault);
      if (w.ok) {
        file = w.file;
        have = partial;
      } else kept.push({ h, reason: w.reason });
    }
    for (const { h, reason } of kept) {
      const at = toServer(st.regions, h.b0);
      const msg = 'this passage could not be written to the file (' + reason + '); the file keeps its version, the rest keeps syncing';
      const r: Region = { at, len: h.b1 - h.b0, file: A.slice(h.a0, h.a1), id: null, why: msg };
      r.comment = await this.listPassage(st, Bv.slice(h.b0, h.b1), r.file, msg);
      st.regions.push(r);
      this.notice(st, 'both kept', msg);
    }
    if (file !== st.agreedFile && !this.writeFile(st, st.agreedFile, file)) return;
    st.known.push({ file, server: have, from: 'server' });
    st.agreedFile = file;
    st.agreedServer = have;
  }

  /** Writes a note's file when it still holds expected, keeping its earlier version outside the folder first. */
  writeFile(st: NoteState, expected: string, next: string): boolean {
    if (!this.ownsPath(st)) return false;
    const raw = this.raw(st.rel);
    if (raw.replace(/\r\n?/g, '\n') !== expected) return false;
    this.versions.save(st.docId, raw);
    const done = swapFile(this.root, st.rel, withEndings(next, raw), expected, () => this.hook?.('before-write', st.rel));
    // A save that came in between is kept: put back in place, or with the earlier versions, and read as a save.
    if (done.displaced !== null) this.versions.save(st.docId, done.displaced);
    if (!done.written) return false;
    st.agreedMtime = mtimeOf(this.root, st.rel);
    this.writes++;
    this.onWrite?.(st.rel);
    return true;
  }

  /** The file's bytes as text, line endings as they are. */
  raw(rel: string): string {
    return readRaw(this.root, rel);
  }

  /** Whether the note's folder still holds this note: its meta.json names its id. */
  ownsPath(st: NoteState): boolean {
    try {
      return metaId(this.root, st.rel) === st.docId;
    } catch {
      return false;
    }
  }

  /** The note hook's write: a marker-only change, recorded as synced with the server text unchanged. */
  writeNote(rel: string, bytes: Uint8Array, expectHash: string): boolean {
    const st = [...this.notes.values()].find((n) => n.rel === rel && !n.gone);
    let current: Buffer;
    try {
      current = Buffer.from(this.raw(rel));
    } catch {
      return false;
    }
    if (hashOf(current) !== expectHash) return false;
    if (st && !this.ownsPath(st)) return false;
    const key = st?.docId ?? rel;
    const before = current.toString('utf8');
    this.versions.save(key, before);
    const done = swapFile(this.root, rel, new TextDecoder().decode(bytes), before.replace(/\r\n?/g, '\n'), () => this.hook?.('before-write', rel));
    if (done.displaced !== null) this.versions.save(key, done.displaced);
    if (!done.written) return false;
    if (st) {
      const text = this.read(rel);
      st.known.push({ file: text, server: st.agreedServer, from: 'server' });
      st.agreedFile = text;
      st.agreedMtime = mtimeOf(this.root, rel);
      this.save(st);
    }
    this.onWrite?.(rel);
    return true;
  }

  /** Puts back the file's earlier version n (the latest when absent); answers its number, or null when there is none. */
  putBack(docId: string, n?: number): number | null {
    const st = this.notes.get(docId);
    if (!st) return null;
    const all = this.versions.list(docId);
    const which = n ?? all[all.length - 1];
    if (which === undefined) return null;
    const text = this.versions.read(docId, which);
    if (text === null) return null;
    const now = this.raw(st.rel);
    this.versions.save(docId, now);
    // Read as a save of the file: merged by passage on the next pass.
    const done = swapFile(this.root, st.rel, text, now.replace(/\r\n?/g, '\n'));
    if (done.displaced !== null) this.versions.save(docId, done.displaced);
    return done.written ? which : null;
  }

  /**
   * The slow safety check: when a note has been quiet, the file's clean body (markers aside) is compared with the
   * server's text. A plain difference nothing waits on is written back by passage; any other is listed.
   */
  async quietCheck(st: NoteState): Promise<'same' | 'repaired' | 'listed' | 'skipped'> {
    if (st.gone) return 'skipped';
    st.checkedAt = Date.now();
    const F = this.read(st.rel);
    if (F !== st.agreedFile) return 'skipped';
    const S = await this.remote.export(st.docId);
    if (S === null) return 'skipped';
    const V = this.view(st, S);
    if (V === null || V !== st.agreedServer) return 'skipped';
    const X = await this.convert(F, true);
    if (X === V) {
      this.save(st);
      return 'same';
    }
    if (!st.regions.length) {
      // The file fell behind: written back from what it holds to what the server holds.
      st.agreedServer = X;
      const before = st.regions.length;
      await this.serverToFile(st, V);
      this.notice(st, 'repaired', 'the file had fallen behind the app; the passages that differed were written to it');
      this.save(st);
      return st.regions.length > before ? 'listed' : 'repaired';
    }
    const msg = 'the file and the app differ outside the passages that wait; nothing was changed';
    if (!st.listed.some((p) => p.sig === 'quiet:' + hashOf(X + V))) {
      this.notice(st, 'both kept', msg);
      st.listed.push({ sig: 'quiet:' + hashOf(X + V), comment: await this.listNote(st, 'The file on the Mac and this note differ outside the passages that wait, and the sync changed neither. Resolve this comment once they match.') });
    }
    this.save(st);
    return 'listed';
  }

  /** Writes one entry of the kept-both list as a comment on the passage in the app. */
  async listPassage(st: NoteState, server: string[], file: string[], why: string): Promise<string | null> {
    if (!this.listInApp) return null;
    const quote = server.find((l) => l.trim() !== '')?.trim().slice(0, 200);
    const text = 'Notes sync: ' + why + '.\n\nThe file on the Mac has this version of the passage:\n\n' + (excerpt(file) || '(nothing)')
      + '\n\nResolve this comment to keep the version here: the file then takes it.';
    try {
      return await this.remote.comment(st.docId, text, quote);
    } catch {
      return null;
    }
  }

  async listNote(st: NoteState, text: string): Promise<string | null> {
    if (!this.listInApp) return null;
    try {
      const id = await this.remote.comment(st.docId, 'Notes sync: ' + text);
      if (st.gone) st.goneComment = id;
      return id;
    } catch {
      return null;
    }
  }

  /** The kept-both list: everything that waits for her, by note. */
  waiting(): Waiting[] {
    const out: Waiting[] = [];
    for (const st of this.notes.values()) {
      if (st.gone) out.push({ docId: st.docId, rel: st.rel, what: 'note', why: st.gone, comment: st.goneComment ?? null });
      for (const r of st.regions) out.push({ docId: st.docId, rel: st.rel, what: 'passage', why: r.why, suggestion: r.id, comment: r.comment ?? null });
      for (const p of st.putbacks) out.push({ docId: st.docId, rel: st.rel, what: 'put-back', why: 'a put-back waits as a suggestion', suggestion: p.id });
      for (const p of st.listed) out.push({ docId: st.docId, rel: st.rel, what: p.sig.startsWith('quiet:') ? 'note' : 'put-back', why: 'listed: a suggestion cannot hold it', comment: p.comment });
      for (const m of st.mediaRefused ?? []) out.push({ docId: st.docId, rel: st.rel, what: 'picture', why: m.name + ': ' + m.why });
    }
    for (const [rel, why] of this.unsynced) out.push({ docId: '', rel, what: 'note', why });
    return out;
  }

  noteOf(rel: string): NoteState | undefined {
    return [...this.notes.values()].find((n) => n.rel === rel && !n.gone);
  }

  /** Whether the note's file holds the server's text now, passages that wait aside. */
  async inStep(st: NoteState): Promise<boolean> {
    const S = await this.remote.export(st.docId);
    if (S === null) return false;
    const V = this.view(st, S);
    return V !== null && V === st.agreedServer && this.read(st.rel) === st.agreedFile && (await this.convert(st.agreedFile, true)) === V;
  }
}

/** A refused change's reason, without note text. */
function refusalOf(w: PushResponse): string {
  if (w.ok) return 'part did not fit';
  return w.reason;
}

export const noteTitleOf = (rel: string): string => basename(rel, extname(rel));

/** The ids a sync knows, kept in a file. */
export function fileIds(path: string): KnownIds {
  let data: { ids: string[]; metas: string[] } = { ids: [], metas: [] };
  try {
    data = { ids: [], metas: [], ...(JSON.parse(readFileSync(path, 'utf8')) as object) };
  } catch {
    // None yet.
  }
  const write = () => writeFileSync(path, JSON.stringify(data));
  return {
    has: (id) => data.ids.includes(id),
    add: (id) => {
      if (data.ids.includes(id)) return;
      data.ids.push(id);
      write();
    },
    created: (rel) => {
      if (data.metas.includes(rel)) return;
      data.metas.push(rel);
      write();
    },
  };
}

/**
 * The last agreed text with the app's own lines in each waiting passage, and those passages as forced ranges in it;
 * null when a passage cannot be placed on it. B: the agreed view; V: the view now; S: the server now, on which regions
 * are placed.
 */
export function agreedServerSide(B: string, V: string, S: string, regions: Region[]): { B: string; forced: Forced[] } | null {
  const Bl = B.split('\n');
  const Sl = S.split('\n');
  const vb = lineDiff(V.split('\n'), Bl).a2b;
  const sorted = [...regions].sort((a, b) => a.at - b.at);
  const ranges = viewRanges(sorted);
  const placed: { a0: number; a1: number; lines: string[] }[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const r = ranges[i]!;
    let a0: number;
    let a1: number;
    if (r.a1 > r.a0) {
      a0 = vb[r.a0]!;
      a1 = vb[r.a1 - 1]! + 1;
      if (a0 < 0 || a1 - a0 !== r.a1 - r.a0) return null;
      for (let k = r.a0; k < r.a1; k++) if (vb[k] !== a0 + (k - r.a0)) return null;
    } else {
      const prev = r.a0 === 0 ? -1 : vb[r.a0 - 1]!;
      if (r.a0 > 0 && prev < 0) return null;
      a0 = a1 = prev + 1;
    }
    placed.push({ a0, a1, lines: Sl.slice(sorted[i]!.at, sorted[i]!.at + sorted[i]!.len) });
  }
  const out = [...Bl];
  const forced: Forced[] = [];
  let shift = 0;
  for (const q of placed) {
    out.splice(q.a0 + shift, q.a1 - q.a0, ...q.lines);
    forced.push({ a0: q.a0 + shift, a1: q.a0 + shift + q.lines.length, kind: 'clash' });
    shift += q.lines.length - (q.a1 - q.a0);
  }
  return { B: out.join('\n'), forced };
}
