// The notes sync: one folder of moss notes and the server, kept in step both ways.
//
// The rule. A file save goes up as a push against the last text both sides agreed on, and the server merges it with
// her edits since. One exception, the put-back: a save that puts a passage back as it was before a recent edit. There
// her words go up instead, and the file's version of the passage becomes one suggestion, with any passage where both
// sides changed the same lines. A file older than the last agreed one (a restored backup) makes every change a
// put-back. The server's changes are written into the file passage by passage, and only over the text last agreed on.
// When the sync is unsure of a note (a refused push, a suggestion kept only in part, a title or property both sides
// changed, a note deleted on either side, a file it cannot read), it stops that note: nothing is written, sent or
// deleted for it, both versions stay as they are, and her list says what happened. A passing failure (a rate limit,
// the network) is not unsure: the same step runs again later. Every push, suggestion and create carries an op id kept
// before it is sent, so a step cut short is sent again as the same request and answered as it was.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, openSync, writeSync, fsyncSync, closeSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { basename, dirname, extname, join } from 'node:path';
import type { MossFiles, PushResponse } from '@moss-multi/protocol/push';
import { parseMoss, renderMoss } from '../moss-format.ts';
import { checkRoot, confined } from '../workspace.ts';
import { RateLimited } from '../sync.ts';
import { type Known, lineDiff, merge3, putBacks, replaceAt, type Forced, withTail } from './lines.ts';
import { ensureId, hashOf, isMossRel, metaId, mtimeOf, readRaw, readText, Versions, walkNotes, withEndings } from './folder.ts';
import { type Comments, commentsSig, markedText, readComments, type Sidecar, stable, withHeld, withServerMarkers, writeComments } from './comments.ts';
import type { NotesRemote, RemoteDoc } from './remote.ts';
import { type Convert, writeBack, type WriteBackFault } from './write-back.ts';

/** How many of the latest texts the put-back check looks back over. */
export const RECENT = 30;
/** How long the file's earlier copy is watched for a late save into it, after the sync replaced the file. */
export const LATE_SAVE_MS = 2_000;

/** A request sent and not yet answered: sent again as the same request, under the same op id, after a crash. */
export interface Pending {
  op: string;
  kind: 'push' | 'suggest';
  base: string;
  next: string;
  /** The file save and its server form the push carries, agreed once it is answered. */
  file: string;
  X: string;
  /** The text the push started from, for the suggestion after it. */
  B: string;
  /**
   * A push's comments (key-sorted JSON): the file's comments.json and the agreed one, sent again as they were; the
   * sidecar as it was read, so the answer is written only over that; deferNew for a put-back's clean text, whose new
   * threads go up with the next save.
   */
  comments?: string;
  baseComments?: string;
  sidecar?: Sidecar;
  deferNew?: boolean;
}

export interface NoteState {
  /** The note's id: its meta.json id, and the doc's id on the server. */
  docId: string;
  rel: string;
  /** The file's title and the server's, as last agreed. */
  title?: string;
  seenTitle?: string;
  /** When the server's copy was created: a new value means the copy was replaced. */
  epoch: number;
  agreedFile: string;
  agreedServer: string;
  agreedMtime: number;
  /** The file's size and identity when last agreed: a pass looks at these, not the text. */
  agreedSize?: number;
  agreedIno?: number;
  known: Known[];
  seenUpdatedAt: number;
  /** Why the sync stopped this note, and its entry in the app; cleared once file and server hold the same text. */
  stopped?: { why: string; comment?: string | null };
  gone?: string;
  goneComment?: string | null;
  pending?: Pending;
  /** The file's earlier copy a write left, watched for a late save into it, with the agreed texts before the write. */
  watch?: { path: string; hash: string; until: number; wrote: string; prior: { file: string; server: string } };
  /** New pictures of a file save still waiting for the upload limit: the lines that use them wait with them. */
  heldPictures?: string[];
  mediaRetry?: string[];
  mediaRefused?: { name: string; why: string }[];
  /** comments.json as both sides last agreed on it (key-sorted JSON); absent before the first, which drops nothing. */
  agreedComments?: string;
  /** comments.json's size, time and identity when last agreed. */
  commentsSig?: string;
  /** The server's comments-changed time when last looked at. */
  seenCommentsAt?: number;
  /** Entries of the file the server holds as they were and does not take (a picture, say): kept in the file on a pull. */
  heldComments?: string[];
}

/** Stops the pass where it is (the folder replaced; a test's kill). Never caught per note. */
export class Stop extends Error {}

/** The notes a meta.json id may tie a file to: those this sync made. */
export interface KnownIds {
  has(id: string): boolean;
  add(id: string): void;
  created(metaRel: string): void;
}

/** Points inside a pass where a test may change either side, or stop the process. */
export type HookPoint = 'file-read' | 'before-write' | 'after-write';

export interface Notice {
  docId: string;
  rel: string;
  kind: 'deleted' | 'stopped' | 'suggested' | 'resumed' | 'media' | 'late save';
  message: string;
}

/** One entry of her list: a note that waits for her, and why. */
export interface Waiting {
  docId: string;
  rel: string;
  what: 'note' | 'picture';
  why: string;
  comment?: string | null;
}

/** Faults a test plants to see that its checks catch them. */
export type Fault = '' | WriteBackFault | 'no-put-back-guard' | 'no-late-check';

export interface NotesSyncOptions {
  root: string;
  stateDir: string;
  remote: NotesRemote;
  include?: (rel: string) => boolean;
  fault?: Fault;
  /** Writes her list's entries as comments on the notes in the app. */
  listInApp?: boolean;
  onWrite?: (rel: string) => void;
  known?: KnownIds;
  /** Before the first copy is complete: the notes and pictures she confirmed may go up; anything else stops the sync. */
  confirmed?: Set<string> | null;
  /** Test only: called at each point inside a pass. */
  hook?: (point: HookPoint, rel: string) => void;
  /** Test only: the clock for late-save watches. */
  now?: () => number;
}

const norm = (text: string) => text.replace(/\r\n?/g, '\n');
/** The agreed file when only its server form is known: any file differs from it, so the file goes up as a save. */
const UNKNOWN_FILE = '\u0000';
const opId = () => 'ns-' + randomUUID();

/** A note's properties as top-level YAML keys with their lines, from a text's leading frontmatter. */
export function propertiesOf(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const m = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  if (!m) return out;
  let key: string | null = null;
  for (const line of m[1]!.split('\n')) {
    const k = /^([^\s#][^:]*):/.exec(line);
    if (k) {
      key = k[1]!.trim();
      out.set(key, line);
    } else if (key !== null) out.set(key, out.get(key)! + '\n' + line);
  }
  return out;
}

/** A property both sides changed since B, each its own way. */
export function propertyClash(B: string, S: string, X: string): string | null {
  const b = propertiesOf(B);
  const s = propertiesOf(S);
  const x = propertiesOf(X);
  for (const key of new Set([...b.keys(), ...s.keys(), ...x.keys()])) {
    const [vb, vs, vx] = [b.get(key), s.get(key), x.get(key)];
    if (vs !== vb && vx !== vb && vs !== vx) return key;
  }
  return null;
}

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
  readonly now: () => number;
  /** New notes that could not be copied up, by path, with why: listed, and tried again each pass. */
  unsynced = new Map<string, string>();
  /** Creates sent and not yet answered, by note id: sent again under the same op id. */
  creating = new Map<string, string>();
  picturesFirst?: (st: NoteState, newNames: Set<string>) => Promise<Set<string>>;
  #docs: Map<string, RemoteDoc> | null = null;
  /** Each note's file as this pass read it. */
  #readNow = new Map<string, string>();
  /** A comments push's answer, until the save it carried is agreed. */
  #answers = new Map<string, { moss?: MossFiles; held?: { id: string }[] }>();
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
    this.now = options.now ?? Date.now;
    this.known = options.known ?? fileIds(join(this.stateDir, 'ids.json'));
    this.convert = (file, moss) => this.remote.convert(file, moss);
    this.versions = new Versions(this.stateDir);
    mkdirSync(join(this.stateDir, 'notes'), { recursive: true });
    this.unsynced = new Map(readJson<[string, string][]>(join(this.stateDir, 'unsynced.json')) ?? []);
    this.creating = new Map(readJson<[string, string][]>(join(this.stateDir, 'creating.json')) ?? []);
    for (const name of readdirSync(join(this.stateDir, 'notes'))) {
      if (!name.endsWith('.json')) continue;
      const st = readJson<NoteState>(join(this.stateDir, 'notes', name));
      if (st) this.notes.set(st.docId, st);
    }
  }

  save(st: NoteState): void {
    st.known = st.known.slice(-(RECENT + 1));
    writeAtomic(join(this.stateDir, 'notes', st.docId + '.json'), JSON.stringify(st));
  }

  notice(st: { docId: string; rel: string }, kind: Notice['kind'], message: string): void {
    this.notices.push({ docId: st.docId, rel: st.rel, kind, message });
    if (this.notices.length > 1000) this.notices.splice(0, this.notices.length - 1000);
  }

  read(rel: string): string {
    const text = readText(this.root, rel);
    this.hook?.('file-read', rel);
    return text;
  }

  get copied(): boolean {
    return existsSync(join(this.stateDir, 'first-copy.json'));
  }

  checkConfirmed(rel: string): void {
    if (this.confirmed && !this.copied && !this.confirmed.has(rel)) {
      throw new Stop(rel + ' is not in the list you confirmed, so the first copy stopped before sending it. Run moss-multi notes dry-run and confirm the new list to go on');
    }
  }

  async docs(fresh = false): Promise<Map<string, RemoteDoc>> {
    if (fresh || !this.#docs) this.#docs = await this.remote.docs();
    return this.#docs;
  }

  /** Every moss note in the folder by id, and the ids two files claim. A note without meta.json gets one. */
  scan(): { files: Map<string, string>; twice: Map<string, string[]> } {
    this.sameRoot();
    const files = new Map<string, string>();
    const twice = new Map<string, string[]>();
    for (const rel of walkNotes(this.root)) {
      if (!isMossRel(rel) || !this.include(rel)) continue;
      let id: string | null;
      try {
        id = metaId(this.root, rel) ?? ensureId(this.root, rel, (metaRel) => this.known.created(metaRel));
      } catch {
        continue;
      }
      if (!id) continue;
      if (files.has(id)) twice.set(id, [...(twice.get(id) ?? [files.get(id)!]), rel]);
      else files.set(id, rel);
    }
    this.sameRoot();
    return { files, twice };
  }

  sameRoot(): void {
    try {
      checkRoot(this.root);
    } catch (error) {
      throw new Stop((error instanceof Error ? error.message : String(error)) + '. The notes are not taken as deleted; start the sync again to go on with the folder now there');
    }
  }

  fresh(docId: string, rel: string, F: string, S: string, doc: RemoteDoc | undefined): NoteState {
    return {
      docId, rel, title: parseMoss(F).title, seenTitle: doc?.title, epoch: doc?.createdAt ?? 0, agreedFile: F, agreedServer: S,
      agreedMtime: mtimeOf(this.root, rel), agreedSize: lstatOf(join(this.root, rel))?.size, agreedIno: lstatOf(join(this.root, rel))?.ino, known: [{ file: F, server: S, from: 'adopt' }], seenUpdatedAt: doc?.updatedAt ?? 0,
    };
  }

  /** The first copy: the note is created on the server under its meta.json id, with its comments.json. */
  async adopt(rel: string, docId: string): Promise<NoteState | null> {
    const F = this.read(rel);
    // A sidecar that does not parse, or a link, brings no comments.
    const side = readComments(this.root, rel);
    const comments = side.state === 'read' ? side.value : undefined;
    let op = this.creating.get(docId);
    if (!op) {
      op = opId();
      this.creating.set(docId, op);
      this.#saveCreating();
    }
    const made = await this.remote.create(docId, { markdown: F, ...(comments ? { comments } : {}) }, op);
    this.creating.delete(docId);
    this.#saveCreating();
    if (made === 'taken') {
      this.unsynced.set(rel, 'its meta.json names a note in the app this sync did not make, so it is not tied to it');
      return null;
    }
    // Ours only once the server confirms it made the note under this id.
    this.known.add(docId);
    const doc = (await this.docs(true)).get(docId);
    const st = this.fresh(docId, rel, F, made.content, doc);
    st.agreedComments = stable(side.value);
    st.commentsSig = commentsSig(this.root, rel);
    this.notes.set(docId, st);
    // A create sent again answers with the content it first made: a file saved since then is not that, and goes up as
    // a save against it.
    if ((await this.convert(F, true)) !== made.content) st.agreedFile = UNKNOWN_FILE;
    this.save(st);
    return st;
  }

  /**
   * One pass over the folder: new notes are copied up, moved notes follow their id, notes deleted on either side
   * stop. Answers the notes it synced.
   */
  async round(quick = false): Promise<NoteState[]> {
    const synced: NoteState[] = [];
    const { files, twice } = this.scan();
    const docs = await this.docs(true);
    for (const st of [...this.notes.values()]) {
      if (twice.has(st.docId)) {
        await this.stop(st, 'two files in the folder hold this note\'s id (' + twice.get(st.docId)!.join(', ') + '); nothing syncs it until one of them has another id');
        continue;
      }
      const rel = files.get(st.docId);
      if (!rel) {
        if (!st.gone) {
          st.gone = 'gone from the Mac';
          this.notice(st, 'deleted', 'deleted or moved out of the folder on the Mac; the copy in the app is kept and nothing syncs it any more');
          st.goneComment = await this.listNote(st, 'This note was deleted or moved out of the synced folder on the Mac. This copy is kept, and nothing syncs it any more.');
          this.save(st);
        }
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
        this.notice(st, 'stopped', 'this note did not sync this pass (' + (error instanceof Error ? error.message : String(error)) + '); it is tried again');
      }
    }
    this.unsynced.clear();
    for (const [docId, rel] of files) {
      if (this.notes.has(docId)) continue;
      if (twice.has(docId)) {
        this.unsynced.set(rel, 'another file in the folder holds the same id');
        continue;
      }
      try {
        if (docs.has(docId) && !this.known.has(docId) && !this.creating.has(docId)) {
          this.unsynced.set(rel, 'its meta.json names a note in the app this sync did not make, so it is not tied to it');
          continue;
        }
        this.checkConfirmed(rel);
        const st = await this.adopt(rel, docId);
        if (st) synced.push(st);
      } catch (error) {
        if (error instanceof Stop || error instanceof RateLimited) throw error;
        this.unsynced.set(rel, 'it could not be copied to the app (' + (error instanceof Error ? error.message : String(error)) + '); it is tried again each pass');
      }
    }
    writeAtomic(join(this.stateDir, 'unsynced.json'), JSON.stringify([...this.unsynced]));
    return synced;
  }

  /** Stops the note: nothing is written, sent or deleted for it until file and server hold the same text again. */
  async stop(st: NoteState, why: string): Promise<void> {
    st.pending = undefined;
    // The file as the sync last read it is kept with the saved versions: a save over it while the note is stopped
    // loses nothing.
    const read = this.#readNow.get(st.docId);
    if (read !== undefined) this.versions.save(st.docId, read);
    if (st.stopped?.why === why) {
      this.save(st);
      return;
    }
    if (st.stopped?.comment) await this.remote.resolveComment(st.docId, st.stopped.comment).catch(() => undefined);
    this.notice(st, 'stopped', why);
    st.stopped = { why, comment: await this.listNote(st, 'This note stopped syncing: ' + why + '. The file on the Mac and this note are both kept as they are. Make them the same, by copying one over the other, and the sync goes on.') };
    this.refusals.push(why);
    this.save(st);
  }

  /** The file at this path still holds this note: its meta.json names its id. */
  ownsPath(st: NoteState): boolean {
    try {
      return metaId(this.root, st.rel) === st.docId;
    } catch {
      return false;
    }
  }

  async syncNote(st: NoteState, doc?: RemoteDoc | null): Promise<void> {
    if (st.gone) return;
    if (!this.ownsPath(st)) {
      const rel = this.scan().files.get(st.docId);
      if (!rel) return;
      st.rel = rel;
    }
    if (doc === undefined) doc = (await this.docs(true)).get(st.docId) ?? null;
    if (!doc) {
      await this.goneFromApp(st);
      return;
    }
    if (st.watch && !(await this.lateSave(st))) return;
    if (st.pending) {
      await this.resend(st);
      if (st.stopped) return;
    }
    const S = await this.remote.export(st.docId);
    if (S === null) {
      await this.goneFromApp(st);
      return;
    }
    if (doc.createdAt && st.epoch && doc.createdAt !== st.epoch) {
      await this.stop(st, 'the copy in the app was replaced by another note under the same id');
      return;
    }
    st.epoch ||= doc.createdAt;
    st.seenUpdatedAt = doc.updatedAt;
    // A comment made in the app moves only this time, not updatedAt.
    const commented = (doc.commentsAt ?? 0) !== (st.seenCommentsAt ?? 0);
    st.seenCommentsAt = doc.commentsAt;
    let F: string;
    try {
      F = this.read(st.rel);
    } catch (error) {
      if (error instanceof Stop) throw error;
      await this.stop(st, 'the file could not be read');
      return;
    }
    this.#readNow.set(st.docId, F);
    // Read after the request: the path must still hold this note, or the read is of another note.
    if (!this.ownsPath(st)) return;
    if (st.stopped) {
      if ((await this.convert(F, true)) !== S) return;
      this.notice(st, 'resumed', 'the file and the app hold the same text again; the note syncs again');
      if (st.stopped.comment) await this.remote.resolveComment(st.docId, st.stopped.comment).catch(() => undefined);
      st.stopped = undefined;
      st.known.push({ file: F, server: S, from: 'file' });
      Object.assign(st, { agreedFile: F, agreedServer: S, title: parseMoss(F).title, seenTitle: doc.title });
      this.#stamp(st);
      this.save(st);
      return;
    }
    // A title both sides changed, each its own way, stops the note; one side's goes to the other.
    const fileTitle = parseMoss(F).title;
    // An old save that puts back an earlier title: the recent title stays, on both sides.
    const earlier = new Set(st.known.slice(0, -1).map((k) => parseMoss(k.file).title).filter((t) => t !== st.title));
    const titleBack = fileTitle !== undefined && fileTitle !== st.title && earlier.has(fileTitle);
    const fileRenamed = fileTitle !== undefined && fileTitle !== st.title && !titleBack;
    const appRenamed = doc.title !== st.seenTitle && doc.title !== '' && doc.title !== st.title;
    if (fileRenamed && appRenamed && doc.title !== fileTitle) {
      await this.stop(st, 'the note was renamed on both sides, "' + fileTitle + '" on the Mac and "' + doc.title + '" in the app; pick one and give both the same name');
      return;
    }
    const side = readComments(this.root, st.rel);
    if (this.#agreed(st) === null) {
      await this.stop(st, 'the comments both sides last agreed on could not be read from the sync\'s own records');
      return;
    }
    const pushes = F !== st.agreedFile || this.#commentsChanged(st, side);
    const served = S !== st.agreedServer;
    if (pushes) {
      if (fileRenamed && fileTitle) {
        await this.remote.rename(st.docId, fileTitle);
        st.title = fileTitle;
        st.seenTitle = fileTitle;
      }
      await this.fileToServer(st, F, S, side);
    } else if (served) await this.serverToFile(st, S);
    if (!pushes && (served || commented) && !st.stopped) await this.takeComments(st, side);
    if (!st.stopped && !st.pending && !this.#commentsChanged(st, readComments(this.root, st.rel))) st.commentsSig = commentsSig(this.root, st.rel);
    if (!st.stopped && titleBack && st.title !== undefined) {
      this.notice(st, 'stopped', 'the file put back an earlier title; the note keeps "' + st.title + '"');
      this.titleToFile(st, st.title, fileTitle);
    }
    if (!st.stopped && appRenamed && !fileRenamed) this.titleToFile(st, doc.title);
    else if (!st.stopped && appRenamed) st.seenTitle = doc.title;
    this.save(st);
  }

  async goneFromApp(st: NoteState): Promise<void> {
    st.gone = 'deleted from the app';
    this.notice(st, 'deleted', 'deleted from the app, or no longer there; the file is kept and nothing syncs it any more');
    this.save(st);
  }

  /**
   * A file save goes up. B: the last agreed text; X: the file's server form. Put-backs keep her text and, with any
   * clash, become one suggestion of the file's version.
   */
  async fileToServer(st: NoteState, F: string, S: string, side = readComments(this.root, st.rel)): Promise<void> {
    this.versions.save(st.docId, withEndings(st.agreedFile, this.raw(st.rel)));
    const B = st.agreedServer;
    // The newlines after the last block are the app's (empty paragraphs it keeps there): a file cannot hold them.
    const X = withTail(await this.convert(F, true), B);
    if (X === B && !this.#commentsChanged(st, side)) {
      st.known.push({ file: F, server: X, from: 'file' });
      st.agreedFile = F;
      this.#stamp(st);
      if (S !== B) await this.serverToFile(st, S);
      return;
    }
    const clash = propertyClash(B, S, X);
    if (clash) {
      await this.stop(st, 'the property "' + clash + '" was changed on both sides, each its own way; pick one and give both the same value');
      return;
    }
    // A file older than the last version both agreed on (a backup): every change in it is hers to decide.
    const restored = mtimeOf(this.root, st.rel) < st.agreedMtime - 1000;
    let forced: Forced[];
    if (restored) forced = lineDiff(B.split('\n'), X.split('\n')).hunks.map((h) => ({ a0: h.a0, a1: h.a1, kind: 'putback' as const }));
    else if (this.fault === 'no-put-back-guard') forced = [];
    else forced = putBacks(st.known, B, X, RECENT);
    // Her words go up where the file puts a passage back, as clean text: the new threads' markers go up with the next
    // save. Otherwise the file's text goes up with its markers, beside its comments.json and the agreed one.
    const putBack = forced.length > 0;
    const next = putBack ? merge3(B, B, X, forced).M : markedText(F, side.value);
    st.pending = {
      op: opId(), kind: 'push', base: B, next, file: F, X, B, comments: stable(side.value), baseComments: st.agreedComments ?? '{}',
      sidecar: { ...side, value: {} }, ...(putBack ? { deferNew: true } : {}),
    };
    this.save(st);
    await this.send(st);
  }

  /** Sends the pending request (again, after a crash: the same request under the same op id) and goes on from its answer. */
  async resend(st: NoteState): Promise<void> {
    await this.send(st);
  }

  async send(st: NoteState): Promise<void> {
    const p = st.pending!;
    if (p.kind === 'push') {
      const v = p.comments === undefined
        ? await this.remote.push(st.docId, p.base, p.next, p.op)
        : await this.remote.pushMoss(st.docId, {
          base: p.base, next: p.next, comments: JSON.parse(p.comments) as Comments, baseComments: JSON.parse(p.baseComments ?? '{}') as Comments, op: p.op,
          ...(p.deferNew ? { deferNew: true } : {}),
        });
      // Landed under this op id before, and its answer is no longer kept: the note is read like after any landed push.
      if (!v.ok && v.reason === 'op-done') {
        await this.afterPush(st);
        return;
      }
      if (!v.ok) {
        await this.stop(st, 'the app would not take the file\'s save (' + refusalOf(v) + ')');
        return;
      }
      if (p.comments !== undefined && v.mode === 'edit') this.#answers.set(st.docId, { moss: v.moss, held: v.held });
      await this.afterPush(st);
      return;
    }
    const s = await this.remote.suggest(st.docId, p.base, p.next, p.op);
    if (!s.id || s.partial) {
      await this.stop(st, s.id ? 'the app kept only part of the file\'s version as a suggestion' : 'the file\'s version could not be made a suggestion (' + s.why + ')');
      return;
    }
    this.made++;
    this.notice(st, 'suggested', 'the file\'s version of a passage the app keeps its own way is a suggestion in the app');
    await this.agree(st, p, p.base);
  }

  /** After a push landed: the file's version where the server kept another becomes one suggestion; then the file. */
  async afterPush(st: NoteState): Promise<void> {
    const pushed = st.pending!;
    const S2 = await this.remote.export(st.docId);
    if (S2 === null) {
      await this.goneFromApp(st);
      return;
    }
    // The server keeps the empty paragraphs after the last block (a fresh note's one, say), which the file cannot hold.
    const p = { ...pushed, X: withTail(pushed.X, S2) };
    const { M, groups } = merge3(p.B, S2, p.X);
    let T = M;
    for (const g of [...groups].sort((a, b) => b.at - a.at)) T = replaceAt(T, g.at, g.len, g.t);
    if (T !== S2) {
      st.pending = { ...p, op: opId(), kind: 'suggest', base: S2, next: T };
      this.save(st);
      await this.send(st);
      return;
    }
    await this.agree(st, p, S2);
  }

  /** The save is agreed; the server's text, when it differs, goes to the file. */
  async agree(st: NoteState, p: Pending, S2: string): Promise<void> {
    st.pending = undefined;
    st.known.push({ file: p.file, server: p.X, from: 'file' });
    st.agreedFile = p.file;
    st.agreedServer = p.X;
    this.#stamp(st);
    this.save(st);
    if (S2 !== p.X) await this.serverToFile(st, S2);
    const answer = this.#answers.get(st.docId);
    this.#answers.delete(st.docId);
    if (p.comments !== undefined && !p.deferNew && !st.stopped) await this.takeComments(st, p.sidecar ?? readComments(this.root, st.rel), answer ?? {});
  }

  /**
   * The server's comments go to the file: comments.json is written over the copy that was read (never over one changed
   * since, nor one that could not be read), and the server's markers are moved onto the file's own text when both still
   * hold the agreed text; a held comment's markers stay where the file has them. The comments are agreed as the server holds them either way. answer: the
   * push's; without its files (a pull, or a push sent again after the note moved on) they are read from the server.
   */
  async takeComments(st: NoteState, read: Sidecar, answer?: { moss?: MossFiles; held?: { id: string }[] }): Promise<void> {
    const moss = answer?.moss ?? (await this.remote.moss(st.docId));
    if (!moss) return;
    if (answer) st.heldComments = answer.held?.length ? answer.held.map((h) => h.id) : undefined;
    const now = readComments(this.root, st.rel);
    // A pushed answer already keeps the held entries as the file has them; a read copy does not hold them.
    const value = answer?.moss ? moss.comments : withHeld(moss.comments, now.value, st.heldComments);
    const next = stable(value);
    if (stable(now.value) !== next && !(read.state === 'missing' && next === '{}')) writeComments(this.root, st.rel, read, value);
    st.agreedComments = next;
    if (moss.base === st.agreedServer) {
      let F: string | null = null;
      try {
        F = this.read(st.rel);
      } catch (error) {
        if (error instanceof Stop) throw error;
      }
      // A pushed answer places the held comments' markers where the file has them; a read copy knows nothing of them.
      const G = F === st.agreedFile ? withServerMarkers(F, moss, answer?.moss ? new Set() : new Set(st.heldComments)) : null;
      if (F !== null && G !== null && G !== F && withTail(await this.convert(G, true), st.agreedServer) === st.agreedServer && this.writeFile(st, F, G) === 'written') {
        st.known.push({ file: G, server: st.agreedServer, from: 'server' });
        st.agreedFile = G;
      }
    }
    this.save(st);
  }

  /** The agreed comments; {} before the first, null when the record of them is damaged. */
  #agreed(st: NoteState): Comments | null {
    if (st.agreedComments === undefined) return {};
    try {
      const value = JSON.parse(st.agreedComments) as unknown;
      return value && typeof value === 'object' && !Array.isArray(value) ? (value as Comments) : null;
    } catch {
      return null;
    }
  }

  /** Whether comments.json holds other comments than were agreed; one that cannot be read changed nothing. */
  #commentsChanged(st: NoteState, side: Sidecar): boolean {
    return side.state !== 'unreadable' && stable(side.value) !== (st.agreedComments ?? '{}');
  }

  /** Records the file's time, size and identity as agreed. */
  #stamp(st: NoteState): void {
    try {
      const s = lstatSync(join(this.root, confined(this.root, st.rel)));
      st.agreedMtime = s.mtimeMs;
      st.agreedSize = s.size;
      st.agreedIno = s.ino;
    } catch {
      // Gone: the next pass finds it.
    }
  }

  /** Whether a note needs no look this pass: its file's time, size and identity, and its listing, are as agreed. */
  unchanged(st: NoteState, doc: RemoteDoc | undefined): boolean {
    if (!doc || st.pending || st.watch || st.mediaRetry?.length || st.heldPictures?.length) return false;
    if (doc.updatedAt !== st.seenUpdatedAt || (doc.commentsAt ?? 0) !== (st.seenCommentsAt ?? 0) || doc.title !== st.seenTitle || (st.epoch && doc.createdAt !== st.epoch)) return false;
    const s = lstatOf(join(this.root, st.rel));
    return !!s && s.mtimeMs === st.agreedMtime && s.size === st.agreedSize && s.ino === st.agreedIno && commentsSig(this.root, st.rel) === (st.commentsSig ?? '');
  }

  /** Writes title into the file's title line, which reads `from` (the agreed title when absent). */
  titleToFile(st: NoteState, title: string, from = st.title): void {
    const F = st.agreedFile;
    const L = F.split('\n');
    const i = L.indexOf('# ' + from);
    st.seenTitle = title;
    if (i < 0 || L.indexOf('# ' + from, i + 1) >= 0) return;
    L[i] = '# ' + title;
    const F2 = L.join('\n');
    if (this.writeFile(st, F, F2) !== 'written') return;
    st.title = title;
    st.known.push({ file: F2, server: st.agreedServer, from: 'server' });
    st.agreedFile = F2;
  }

  /** Writes the server's changes into the file, passage by passage, only over the text last agreed. */
  async serverToFile(st: NoteState, V: string): Promise<void> {
    const fault = this.fault === 'cut-neighbours' || this.fault === 'extra-line' ? this.fault : '';
    const wb = await writeBack(st.agreedFile, st.agreedServer, V, true, this.convert, fault);
    let file: string | null = wb.ok ? wb.file : null;
    if (!file) {
      // The whole note in the file's form, its title line kept: used only when it converts back exactly.
      const whole = renderMoss(V, st.title ?? parseMoss(st.agreedFile).title ?? '', []);
      if (withTail(await this.convert(whole, true), V) === V) file = whole;
    }
    if (file === null) {
      await this.stop(st, 'the app\'s changes could not be written into the file exactly (' + (wb.ok ? '' : wb.reason) + ')');
      return;
    }
    if (this.writeFile(st, st.agreedFile, file) !== 'written') return;
    st.known.push({ file, server: V, from: 'server' });
    st.agreedFile = file;
    st.agreedServer = V;
  }

  /**
   * Writes a note's file when it still holds expected: a new file is made beside it, the file there now is linked into
   * the saved versions and checked, and the new one is renamed into place. A save into the old file after that (a
   * program still writing to it) is found in the linked copy, now and again a little later, and is the next save.
   */
  writeFile(st: NoteState, expected: string, next: string): 'written' | 'changed' | 'late' {
    if (!this.ownsPath(st)) return 'changed';
    const target = join(this.root, confined(this.root, st.rel));
    let raw: string;
    try {
      raw = this.raw(st.rel);
    } catch {
      return 'changed';
    }
    if (norm(raw) !== expected) return 'changed';
    const bytes = withEndings(next, raw);
    const temp = join(dirname(target), '.' + basename(target) + '.' + randomBytes(6).toString('hex') + '.tmp');
    const fd = openSync(temp, 'wx');
    try {
      writeSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const kept = this.versions.link(st.docId, target);
    const linked = () => (existsSync(kept) ? readFileSync(kept, 'utf8') : null);
    if (linked() !== raw) {
      rmSync(temp, { force: true });
      return 'changed';
    }
    this.hook?.('before-write', st.rel);
    const keptIno = lstatSync(kept).ino;
    if (lstatOf(target)?.ino !== keptIno) {
      // The file was replaced since it was linked: that one stands, and is read as a save.
      rmSync(temp, { force: true });
      return 'changed';
    }
    renameSync(temp, target);
    this.writes++;
    this.onWrite?.(st.rel);
    this.hook?.('after-write', st.rel);
    this.#stamp(st);
    const prior = { file: st.agreedFile, server: st.agreedServer };
    st.watch = { path: kept, hash: hashOf(raw), until: this.now() + LATE_SAVE_MS, wrote: next, prior };
    if (this.fault !== 'no-late-check' && linked() !== raw) {
      this.#takeLate(st, linked()!);
      return 'late';
    }
    return 'written';
  }

  /**
   * A watched earlier copy: a late save into it is the next save (put in place while the file still holds what the
   * sync wrote, the agreed texts back to before that write); answers false when the note stopped.
   */
  async lateSave(st: NoteState): Promise<boolean> {
    const w = st.watch!;
    const now = existsSync(w.path) ? readFileSync(w.path, 'utf8') : null;
    if (now !== null && hashOf(now) !== w.hash) {
      let file: string | null = null;
      try {
        file = this.raw(st.rel);
      } catch {
        // Gone: handled below as a changed file.
      }
      if (file !== null && norm(file) === w.wrote) this.#takeLate(st, now);
      else {
        st.watch = undefined;
        await this.stop(st, 'a program wrote into the earlier file after the sync replaced it, and the file changed since; the earlier one is kept in the saved versions');
        return false;
      }
    } else if (this.now() >= w.until) st.watch = undefined;
    this.save(st);
    return true;
  }

  #takeLate(st: NoteState, late: string): void {
    const w = st.watch!;
    const target = join(this.root, confined(this.root, st.rel));
    const temp = join(dirname(target), '.' + basename(target) + '.' + randomBytes(6).toString('hex') + '.tmp');
    writeFileSync(temp, late, { flag: 'wx' });
    renameSync(temp, target);
    this.versions.save(st.docId, withEndings(w.wrote, late));
    st.agreedFile = w.prior.file;
    st.agreedServer = w.prior.server;
    st.watch = undefined;
    this.notice(st, 'late save', 'a save into the earlier file came in after the sync replaced it; it is the next save');
  }

  raw(rel: string): string {
    return readRaw(this.root, rel);
  }

  async listNote(st: NoteState, text: string): Promise<string | null> {
    if (!this.listInApp) return null;
    try {
      return await this.remote.comment(st.docId, 'Notes sync: ' + text);
    } catch {
      return null;
    }
  }

  /** Her list: every note that waits for her, and why. */
  waiting(): Waiting[] {
    const out: Waiting[] = [];
    for (const st of this.notes.values()) {
      if (st.gone) out.push({ docId: st.docId, rel: st.rel, what: 'note', why: st.gone, comment: st.goneComment ?? null });
      else if (st.stopped) out.push({ docId: st.docId, rel: st.rel, what: 'note', why: st.stopped.why, comment: st.stopped.comment ?? null });
      for (const m of st.mediaRefused ?? []) out.push({ docId: st.docId, rel: st.rel, what: 'picture', why: m.name + ': ' + m.why });
    }
    for (const [rel, why] of this.unsynced) out.push({ docId: '', rel, what: 'note', why });
    return out;
  }

  noteOf(rel: string): NoteState | undefined {
    return [...this.notes.values()].find((n) => n.rel === rel && !n.gone);
  }

  #saveCreating(): void {
    writeAtomic(join(this.stateDir, 'creating.json'), JSON.stringify([...this.creating]));
  }
}

function refusalOf(w: PushResponse): string {
  if (w.ok) return 'part did not fit';
  return 'message' in w && typeof w.message === 'string' ? w.reason + ': ' + w.message : w.reason;
}

const lstatOf = (path: string) => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Writes a state file whole: a reader never sees half of it. */
function writeAtomic(path: string, text: string): void {
  const temp = path + '.' + randomBytes(4).toString('hex') + '.tmp';
  writeFileSync(temp, text);
  renameSync(temp, path);
}

export const noteTitleOf = (rel: string): string => basename(rel, extname(rel));

/** The ids a sync knows, kept in a file. */
export function fileIds(path: string): KnownIds {
  let data: { ids: string[]; metas: string[] } = { ids: [], metas: [] };
  data = { ...data, ...(readJson<object>(path) ?? {}) };
  const write = () => writeAtomic(path, JSON.stringify(data));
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

