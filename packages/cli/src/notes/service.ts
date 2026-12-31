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
// the network) is not unsure: the same step runs again later.
//
// The journal. Every push, suggestion and create carries an op id, and every file write names the aside it leaves;
// both are in the note's journal before the step, so a step cut short is sent again as the same request, or its
// file put right, before anything else at the next start. A step's journal entry goes once its answer is applied and
// the note's state saved. The agreed texts move on only once what was written reads back as written.
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, extname, join } from 'node:path';
import { parseFrontmatter } from '@moss-multi/core/frontmatter';
import type { MossFiles, PushResponse } from '@moss-multi/protocol/push';
import { frontmatterOf, parseMoss, renderMoss } from '../moss-format.ts';
import { checkRoot, confined, type MediaState } from '../workspace.ts';
import { RateLimited } from '../sync.ts';
import { type Known, lineDiff, merge3, putBacks, replaceAt, type Forced, TooManyLines, withTail } from './lines.ts';
import { asideText, cleanTemps, ensureId, settleAsides, hashOf, isMossRel, mtimeOf, readId, readRaw, readText, swapFile, type SwapStep, Versions, walkNotes, withEndings, writeNew } from './folder.ts';
import { type Comments, commentsSig, markedText, readComments, type Sidecar, stable, withHeld, withServerMarkers, writeComments } from './comments.ts';
import type { NotesRemote, RemoteDoc } from './remote.ts';
import { carryMarkers, type Convert, meaningful, sameMeaning, writeBack, type WriteBackFault } from './write-back.ts';

/** How many of the latest texts the put-back check looks back over. */
export const RECENT = 30;
/** How long the file's earlier copy is watched for a late save into it, after the sync replaced the file. */
export const LATE_SAVE_MS = 2_000;

/** A picture a note uses that is neither here nor on the server is looked for once a minute, for a day. */
export const AWAIT_RETRY_MS = 60_000;
export const AWAIT_FOR_MS = 24 * 60 * 60_000;
/** The most refusals kept for the log. */
const REFUSALS = 200;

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
  /** The server copy it is for: a request is never sent to a copy made since under the same id. */
  epoch: number;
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

/**
 * A file write under way, or the earlier file it left: the aside beside the note, watched for a late save into it, with
 * the agreed texts before the write and those it agrees on once the new file stands.
 */
/** A create under way: its op and the exact words it went with, so one sent again is the same. */
export interface Creating {
  op: string;
  /** Absent in an entry of an earlier version, which kept the op alone. */
  markdown?: string;
  comments?: Comments;
}

export interface Watch {
  aside: string;
  /** The aside's hash when the write read it. */
  hash: string;
  until: number;
  wrote: string;
  prior: { file: string; server: string };
  next: { file: string; server: string };
  /** Until the swap is done: a stop before then is put right at the next start. */
  placed?: boolean;
  /** A write to the file alone (picture names), which agrees on nothing. */
  fileOnly?: boolean;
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
  /**
   * Why the sync stopped this note, and its entry in the app. A plain stop clears once file and server hold the same
   * text and title; 'twice' once a complete scan finds one file with the note's id.
   */
  stopped?: { why: string; comment?: string | null; kind?: 'twice' };
  gone?: string;
  goneComment?: string | null;
  /** In the journal, not the state file. */
  pending?: Pending;
  watch?: Watch;
  /**
   * A save found in an aside, older than the file now there: it goes up first, then the file. after: the agreed texts
   * once it is in, when the file holds the sync's own write. In the journal.
   */
  earlier?: { text: string; after?: { file: string; server: string } };
  /** New pictures of a file save still waiting for the upload limit: the lines that use them wait with them. */
  heldPictures?: string[];
  mediaRetry?: string[];
  mediaRefused?: { name: string; why: string }[];
  /** Pictures the note uses that were neither here nor synced: a quick pass looks for them to arrive. */
  mediaAwaited?: string[];
  /** When the first of those was found missing, and when the server was last asked for them (wall clock). */
  mediaAwaitedSince?: number;
  mediaAwaitedAt?: number;
  /** Each picture the note uses as last synced: its hash, size and time, so an unchanged one costs no read or request. */
  media?: Record<string, MediaState>;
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
export type HookPoint = 'file-read' | 'before-write' | 'swap-aside' | 'after-write';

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
  /** Before the first copy is complete: the notes and pictures she confirmed, by path with their hash; anything else stops the sync. */
  confirmed?: Map<string, string> | null;
  /** Test only: called at each point inside a pass. */
  hook?: (point: HookPoint, rel: string) => void;
  /** Test only: the clock for late-save watches; a monotonic one when absent. */
  now?: () => number;
}

const norm = (text: string) => text.replace(/\r\n?/g, '\n');
/** The agreed file when only its server form is known: any file differs from it, so the file goes up as a save. */
const UNKNOWN_FILE = '\u0000';
const opId = () => 'ns-' + randomUUID();
const STEP: Record<SwapStep, HookPoint> = { 'temp-written': 'before-write', aside: 'swap-aside', linked: 'after-write' };

/** A note's properties, parsed as moss parses them, by key: each value as key-sorted JSON. */
export function propertiesOf(text: string): Map<string, string> {
  const head = frontmatterOf(text);
  const out = new Map<string, string>();
  if (!head) return out;
  const data = parseFrontmatter(head);
  // Frontmatter moss cannot read is one property: any change to it is a change to all of it.
  if (!data) return new Map([['(frontmatter)', head]]);
  for (const [key, value] of Object.entries(data)) out.set(key, stable(value));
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

/** F with its title line (after any frontmatter) naming title; null when F has none. */
export function withTitle(F: string, title: string): string | null {
  const head = frontmatterOf(F);
  const rest = F.slice(head.length);
  const lead = /^(?:[^\S\n]*\n)*/.exec(rest)![0].length;
  const end = rest.indexOf('\n', lead);
  const line = end < 0 ? rest.slice(lead) : rest.slice(lead, end);
  if (!/^# \S/.test(line) || parseMoss(F).title !== line.slice(2).trim()) return null;
  return head + rest.slice(0, lead) + '# ' + title + (end < 0 ? '' : rest.slice(end));
}

/** A text as kept on disk: its previous text as the change from the next one, only the newest whole. */
type Delta = [number, number, string];
const delta = (from: string, to: string): Delta => {
  let p = 0;
  while (p < from.length && p < to.length && from[p] === to[p]) p++;
  let s = 0;
  while (s < from.length - p && s < to.length - p && from[from.length - 1 - s] === to[to.length - 1 - s]) s++;
  return [p, s, to.slice(p, to.length - s)];
};
const undelta = (from: string, [p, s, m]: Delta): string => from.slice(0, p) + m + from.slice(from.length - s);

interface Stored { from: Known['from']; file: string | Delta; server: string | Delta }

/** The newest text whole, its server form as the change from it; each older one as the change from the one after it. */
export function packKnown(known: Known[]): Stored[] {
  return known.map((k, i) => {
    const newer = known[i + 1];
    return newer ? { from: k.from, file: delta(newer.file, k.file), server: delta(newer.server, k.server) } : { from: k.from, file: k.file, server: delta(k.file, k.server) };
  });
}

export function unpackKnown(stored: Stored[]): Known[] {
  const out: Known[] = new Array(stored.length);
  for (let i = stored.length - 1; i >= 0; i--) {
    const s = stored[i]!;
    const newer = out[i + 1];
    const file = typeof s.file === 'string' ? s.file : undelta(newer!.file, s.file);
    out[i] = { from: s.from, file, server: typeof s.server === 'string' ? s.server : undelta(newer ? newer.server : file, s.server) };
  }
  return out;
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
  /** Changes the server refused, each with its reason (no note text); the latest REFUSALS. */
  refusals: string[] = [];
  writes = 0;
  made = 0;
  onWrite?: (rel: string) => void;
  readonly known: KnownIds;
  readonly confirmed: Map<string, string> | null;
  readonly hook?: (point: HookPoint, rel: string) => void;
  readonly now: () => number;
  /** New notes that could not be copied up, by path, with why: listed, and tried again each pass. */
  unsynced = new Map<string, string>();
  /** Of those, the ones that failed for a passing reason (the network, say): the first copy is not complete while any is. */
  retrying = new Set<string>();
  /** Notes the last pass left for the rate limit, with its retry-after in seconds. */
  limited = new Map<string, number>();
  /** Creates sent and not yet answered, by note id: sent again under the same op id. */
  creating = new Map<string, Creating>();
  picturesFirst?: (st: NoteState, newNames: Set<string>) => Promise<Set<string>>;
  #docs: Map<string, RemoteDoc> | null = null;
  /** Each note's file as this pass read it. */
  #readNow = new Map<string, string>();
  /** A comments push's answer, until the save it carried is agreed. */
  #answers = new Map<string, { moss?: MossFiles; held?: { id: string }[] }>();
  /** What each note's state and journal files hold now, so an unchanged state is not written again. */
  #saved = new Map<string, string>();
  #journaled = new Map<string, string>();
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
    this.now = options.now ?? (() => performance.now());
    this.known = options.known ?? fileIds(join(this.stateDir, 'ids.json'));
    this.convert = (file, moss) => this.remote.convert(file, moss);
    this.versions = new Versions(this.stateDir);
    mkdirSync(join(this.stateDir, 'notes'), { recursive: true });
    mkdirSync(join(this.stateDir, 'journal'), { recursive: true });
    this.unsynced = new Map(readJson<[string, string][]>(join(this.stateDir, 'unsynced.json')) ?? []);
    // An entry of an earlier version holds the op alone: its create goes with the file as it is now.
    this.creating = new Map((readJson<[string, Creating | string][]>(join(this.stateDir, 'creating.json')) ?? []).map(([id, e]) => [id, typeof e === 'string' ? { op: e } : e]));
    for (const name of readdirSync(join(this.stateDir, 'notes'))) {
      if (!name.endsWith('.json')) continue;
      const path = join(this.stateDir, 'notes', name);
      const raw = readOr(path);
      const stored = raw === null ? null : parseOr<NoteState & { stored?: Stored[] }>(raw);
      if (!stored) continue;
      const { stored: history, ...st } = stored;
      if (history) st.known = unpackKnown(history);
      const top = st.known.at(-1);
      if (st.agreedFile === null && top) st.agreedFile = top.file;
      if (st.agreedServer === null && top) st.agreedServer = top.server;
      const journal = readOr(join(this.stateDir, 'journal', st.docId + '.json'));
      if (journal !== null) {
        Object.assign(st, parseOr<object>(journal) ?? {});
        this.#journaled.set(st.docId, journal);
      }
      this.#saved.set(st.docId, raw!);
      this.notes.set(st.docId, st);
    }
  }

  /**
   * Saves the note: its state when it changed, then its journal (what is under way) when that changed. A journal is
   * written before the step it names, and goes only after the state that step left is saved.
   */
  save(st: NoteState): void {
    st.known = st.known.slice(-(RECENT + 1));
    const { pending, watch, earlier, known, ...rest } = st;
    // The agreed texts are most often the newest known ones: kept once.
    const top = known.at(-1);
    const body = JSON.stringify({
      ...rest, known: [], stored: packKnown(known),
      ...(top && rest.agreedFile === top.file ? { agreedFile: null } : {}), ...(top && rest.agreedServer === top.server ? { agreedServer: null } : {}),
    });
    if (this.#saved.get(st.docId) !== body) {
      writeAtomic(join(this.stateDir, 'notes', st.docId + '.json'), body, false);
      this.#saved.set(st.docId, body);
    }
    const journal = JSON.stringify({ ...(pending ? { pending } : {}), ...(watch ? { watch } : {}), ...(earlier !== undefined ? { earlier } : {}) });
    if ((this.#journaled.get(st.docId) ?? '{}') !== journal) {
      const path = join(this.stateDir, 'journal', st.docId + '.json');
      if (journal === '{}') rmSync(path, { force: true });
      else writeAtomic(path, journal);
      this.#journaled.set(st.docId, journal);
    }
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

  /** Before the first copy is complete, only what she confirmed goes up, as it was when she confirmed it. */
  checkConfirmed(rel: string, bytes?: string | Uint8Array): void {
    if (!this.confirmed || this.copied) return;
    const hash = this.confirmed.get(rel);
    if (hash === undefined) throw new Stop(rel + ' is not in the list you confirmed, so the first copy stopped before sending it. Run moss-multi notes dry-run and confirm the new list to go on');
    if (bytes !== undefined && hash !== '' && hashOf(bytes) !== hash) throw new Stop(rel + ' changed since you confirmed the list, so the first copy stopped before sending it. Run moss-multi notes dry-run and confirm the new list to go on');
  }

  async docs(fresh = false): Promise<Map<string, RemoteDoc>> {
    if (fresh || !this.#docs) this.#docs = await this.remote.docs();
    return this.#docs;
  }

  /**
   * Every moss note in the folder by id, and the ids two files claim. A note without meta.json gets one. complete is
   * false when a folder or a meta.json could not be read: a note missing from it may be out of sight for a moment.
   */
  scan(): { files: Map<string, string>; twice: Map<string, string[]>; complete: boolean } {
    this.sameRoot();
    const files = new Map<string, string>();
    const twice = new Map<string, string[]>();
    const walked = walkNotes(this.root);
    let complete = walked.complete;
    // A note file left aside by a write cut short goes back first, so the note is not taken as gone.
    // An aside a write left while its place was empty goes back; one a watch looks at stays; any other is kept.
    const named = new Set<string>();
    const watched = new Set<string>();
    for (const n of this.notes.values()) {
      if (!n.watch) continue;
      watched.add(basename(n.watch.aside));
      if (!n.watch.placed) named.add(basename(n.watch.aside));
    }
    // A folder left with no note file at all (moved in the moment its file was aside) gets it back too.
    const bare = (aside: string) => {
      try {
        return !readdirSync(join(this.root, aside, '..')).some((n) => n.endsWith('.md') && !n.startsWith('.'));
      } catch {
        return false;
      }
    };
    const back = settleAsides(this.root, walked.asides.filter((aside) => named.has(basename(aside)) || !watched.has(basename(aside))), (aside) => named.has(basename(aside)) || bare(aside), (aside) => {
      // An aside no write is waiting on (its folder renamed during the watch, say): kept with its note's versions.
      const id = readId(this.root, join(aside, '..', 'x.md'));
      if (typeof id === 'string' && this.notes.has(id)) this.versions.keep(id, join(this.root, aside));
    });
    for (const rel of walked.rels.concat(back).sort()) {
      if (!isMossRel(rel) || !this.include(rel)) continue;
      let id: string | null | 'unreadable';
      try {
        id = readId(this.root, rel);
        if (id === null) id = ensureId(this.root, rel, (metaRel) => this.known.created(metaRel));
      } catch {
        id = 'unreadable';
      }
      if (id === 'unreadable') {
        complete = false;
        continue;
      }
      if (!id) continue;
      if (files.has(id)) twice.set(id, [...(twice.get(id) ?? [files.get(id)!]), rel]);
      else files.set(id, rel);
    }
    this.sameRoot();
    return { files, twice, complete };
  }

  sameRoot(): void {
    try {
      checkRoot(this.root);
    } catch (error) {
      throw new Stop((error instanceof Error ? error.message : String(error)) + '. The notes are not taken as deleted; start the sync again to go on with the folder now there');
    }
  }

  fresh(docId: string, rel: string, F: string, S: string, doc: RemoteDoc | undefined): NoteState {
    const st: NoteState = {
      docId, rel, title: parseMoss(F).title, seenTitle: doc?.title, epoch: doc?.createdAt ?? 0, agreedFile: F, agreedServer: S,
      agreedMtime: 0, known: [{ file: F, server: S, from: 'adopt' }], seenUpdatedAt: doc?.updatedAt ?? 0,
    };
    // As read: a save during the create is read on the next pass.
    this.#stamp(st, F);
    return st;
  }

  #started = false;

  /** Once per process, before the first pass: what a stop left is put right, temporary files go, old versions too. */
  start(): void {
    this.#started = true;
    this.sameRoot();
    cleanTemps(this.root, [...this.notes.values()].map((st) => st.rel));
    this.recover();
    this.versions.prune(Date.now());
  }

  /**
   * Puts right what a stop left at the last start: a file write cut short is finished or undone, its aside kept with
   * the saved versions, and a save found in it taken as a save. Requests under way are sent again by their sync.
   */
  recover(): void {
    for (const st of this.notes.values()) {
      const w = st.watch;
      if (!w) continue;
      st.watch = undefined;
      const target = join(this.root, st.rel);
      let now: string | null = null;
      try {
        now = norm(readRaw(this.root, st.rel));
      } catch {
        // Missing, or not one the gate reads.
      }
      const aside = asideText(w.aside);
      if (now === null && aside !== null && !lstatOf(target)) {
        // Stopped in the moment the place was empty: the file that stood there goes back, by a link, so a file that
        // appeared meanwhile is never replaced.
        try {
          try {
            linkSync(w.aside, target);
          } catch (error) {
            // A volume without hard links: an exclusive copy, which never replaces a file either.
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
            copyFileSync(w.aside, target, constants.COPYFILE_EXCL);
          }
          rmSync(w.aside, { force: true });
        } catch {
          // Something took the place: the aside stays, and is read below as a save.
        }
      }
      const placed = now !== null && now === w.wrote;
      const left = asideText(w.aside);
      const late = left !== null && hashOf(left) !== w.hash && norm(left) !== now;
      // A late save was made on the earlier file: it goes up against what was agreed before the write.
      const agreed = placed && !late && !w.fileOnly ? w.next : w.prior;
      Object.assign(st, { agreedFile: agreed.file, agreedServer: agreed.server });
      if (agreed === w.next) st.known.push({ file: w.next.file, server: w.next.server, from: 'server' });
      if (late) {
        this.versions.save(st.docId, left);
        if (placed && (w.fileOnly || markersOf(left) !== markersOf(w.prior.file))) this.#putBack(st, left, now!);
        else st.earlier = { text: norm(left), ...(placed && !w.fileOnly ? { after: w.next } : {}) };
        this.notice(st, 'late save', 'a save into the earlier file was found at the start; it is the next save');
      }
      // Read again on the first pass: the file may hold a save the agreement does not.
      // Its time stays, so a backup put back while the sync was down still reads as older.
      Object.assign(st, { agreedSize: -1, agreedIno: -1 });
      // Recorded before the aside goes: a stop between the two finds the save in the journal.
      this.save(st);
      // Once placed, the saved versions hold the aside already, by a link.
      if (left !== null) {
        if (w.placed) rmSync(w.aside, { force: true });
        else this.versions.keep(st.docId, w.aside);
      }
    }
  }

  /** The first copy: the note is created on the server under its meta.json id, with its comments.json. */
  async adopt(rel: string, docId: string): Promise<NoteState | null> {
    const st0 = { docId, rel } as NoteState;
    const read = this.#readOwn(st0);
    if (!read) return null;
    // A create sent again goes with the words it first went with: the server answers a changed one as another op.
    let entry = this.creating.get(docId);
    if (entry?.markdown === undefined) {
      this.checkConfirmed(rel, read.raw);
      // A sidecar that does not parse, or a link, brings no comments.
      entry = { op: entry?.op ?? opId(), markdown: read.F, ...(read.side.state === 'read' ? { comments: read.side.value } : {}) };
      this.creating.set(docId, entry);
      this.#saveCreating();
    }
    const { op, comments } = entry;
    const F = entry.markdown!;
    const side: Sidecar = { state: 'read', value: comments ?? {}, hash: '' };
    const made = await this.remote.create(docId, { markdown: F, ...(comments ? { comments } : {}) }, op);
    if (made === 'taken') {
      this.creating.delete(docId);
      this.#saveCreating();
      this.unsynced.set(rel, 'its meta.json names a note in the app this sync did not make, so it is not tied to it');
      return null;
    }
    // Ours only once the server confirms it made the note under this id.
    this.known.add(docId);
    const doc = (await this.docs(true)).get(docId);
    const st = this.fresh(docId, rel, F, made.content, doc);
    st.agreedComments = stable(side.value);
    // As read: comments.json saved during the create goes up with the next pass.
    const at = this.#readStat.get(docId);
    st.commentsSig = at && at.text === F && stable(read.side.value) === st.agreedComments ? at.sig : '\u0000';
    // The entries the server could not take (a picture, too long) stay in the file: the server's copy says which.
    if (comments && Object.keys(comments).length) {
      const moss = await this.remote.moss(docId);
      const held = Object.keys(comments).filter((id) => !moss || !Object.hasOwn(moss.comments, id));
      if (held.length) st.heldComments = held;
    }
    // A create sent again answers with the content it first made: a file saved since then is not that, and goes up as
    // a save against it.
    if (withTail(await this.convert(F, true), made.content) !== made.content) st.agreedFile = UNKNOWN_FILE;
    this.notes.set(docId, st);
    this.save(st);
    // The op is dropped only once the note's state is saved: a stop before then sends the same create again.
    this.creating.delete(docId);
    this.#saveCreating();
    return st;
  }

  /**
   * One pass over the folder: new notes are copied up, moved notes follow their id, notes deleted on either side
   * stop. A scan that could not read everything takes no note as moved or deleted. Answers the notes it synced.
   */
  async round(quick = false): Promise<NoteState[]> {
    const synced: NoteState[] = [];
    if (!this.#started) this.start();
    const { files, twice, complete } = this.scan();
    const docs = await this.docs(true);
    for (const st of [...this.notes.values()]) {
      if (twice.has(st.docId)) {
        await this.stop(st, 'two files in the folder hold this note\'s id (' + twice.get(st.docId)!.join(', ') + '); nothing syncs it until one of them has another id', 'twice');
        continue;
      }
      const rel = files.get(st.docId);
      if (!rel) {
        if (!st.gone && complete) {
          st.gone = 'gone from the Mac';
          this.notice(st, 'deleted', 'deleted or moved out of the folder on the Mac; the copy in the app is kept and nothing syncs it any more');
          st.goneComment = await this.listNote(st, 'This note was deleted or moved out of the synced folder on the Mac. This copy is kept, and nothing syncs it any more.');
          this.save(st);
        }
        continue;
      }
      // One file holds the id again, and the scan saw everything: the note is an ordinary stopped one.
      if (st.stopped?.kind === 'twice' && complete) st.stopped = { why: st.stopped.why, comment: st.stopped.comment };
      const moved = rel !== st.rel;
      if (moved) st.rel = rel;
      if (quick && !moved && this.unchanged(st, docs.get(st.docId))) continue;
      try {
        await this.syncNote(st, docs.get(st.docId) ?? null);
        synced.push(st);
      } catch (error) {
        if (error instanceof Stop) throw error;
        // The rate limit holds this note only: the pass goes on with the others.
        if (error instanceof RateLimited) {
          this.limited.set(st.docId, error.retryAfterSec);
          continue;
        }
        this.notice(st, 'stopped', 'this note did not sync this pass (' + (error instanceof Error ? error.message : String(error)) + '); it is tried again');
      }
    }
    this.unsynced.clear();
    this.retrying.clear();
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
        if (error instanceof Stop) throw error;
        this.unsynced.set(rel, 'it could not be copied to the app (' + (error instanceof Error ? error.message : String(error)) + '); it is tried again each pass');
        this.retrying.add(rel);
      }
    }
    writeAtomic(join(this.stateDir, 'unsynced.json'), JSON.stringify([...this.unsynced]));
    return synced;
  }

  /** Stops the note: nothing is written, sent or deleted for it until file and server hold the same text again. */
  async stop(st: NoteState, why: string, kind?: 'twice'): Promise<void> {
    st.pending = undefined;
    // The file as the sync last read it is kept with the saved versions: a save over it while the note is stopped
    // loses nothing; so is a save found in an aside.
    const read = this.#readNow.get(st.docId);
    if (read !== undefined) this.versions.save(st.docId, read);
    if (st.earlier) this.versions.save(st.docId, st.earlier.text);
    st.earlier = undefined;
    if (st.stopped?.why === why) {
      if (kind) st.stopped.kind = kind;
      this.save(st);
      return;
    }
    if (st.stopped?.comment) await this.remote.resolveComment(st.docId, st.stopped.comment).catch(() => undefined);
    this.notice(st, 'stopped', why);
    st.stopped = { why, comment: await this.listNote(st, 'This note stopped syncing: ' + why + '. The file on the Mac and this note are both kept as they are. Make them the same, by copying one over the other, and the sync goes on.'), ...(kind ? { kind } : {}) };
    this.refusals.push(why);
    if (this.refusals.length > REFUSALS) this.refusals.splice(0, this.refusals.length - REFUSALS);
    this.save(st);
  }

  /** The file at this path still holds this note: its meta.json names its id. */
  ownsPath(st: { docId: string; rel: string }): boolean {
    try {
      return readId(this.root, st.rel) === st.docId;
    } catch {
      return false;
    }
  }

  /** The note's file and comments.json, read only while its meta.json names it before and after: never another note's. */
  #readOwn(st: { docId: string; rel: string }): { F: string; side: Sidecar; raw: string } | null {
    if (!this.ownsPath(st)) return null;
    // Its time, size and identity as read: a save that lands after the read changes them, so it is read next time.
    const s = lstatOf(join(this.root, st.rel));
    const raw = readRaw(this.root, st.rel);
    this.hook?.('file-read', st.rel);
    const F = norm(raw);
    const sig = commentsSig(this.root, st.rel);
    const side = readComments(this.root, st.rel);
    if (s) this.#readStat.set(st.docId, { text: F, mtimeMs: s.mtimeMs, size: s.size, ino: s.ino, sig });
    return this.ownsPath(st) ? { F, side, raw } : null;
  }

  /** One note, both ways. A note with more distinct lines than the sync can compare stops. */
  async syncNote(st: NoteState, doc?: RemoteDoc | null): Promise<void> {
    try {
      await this.#syncNote(st, doc);
      // A save found in an aside went up first: the file now goes up after it.
      if (!st.earlier && this.#tookEarlier.delete(st.docId) && !st.stopped && !st.gone) await this.#syncNote(st, undefined);
    } catch (error) {
      if (!(error instanceof TooManyLines)) throw error;
      await this.stop(st, error.message);
    }
  }

  #tookEarlier = new Set<string>();

  async #syncNote(st: NoteState, doc?: RemoteDoc | null, live = false): Promise<void> {
    if (st.gone) return;
    if (!this.ownsPath(st)) {
      const found = this.scan();
      const rel = found.files.get(st.docId);
      if (!rel) return;
      st.rel = rel;
    }
    if (doc === undefined) {
      doc = (await this.docs(true)).get(st.docId) ?? null;
      live = true;
    }
    if (!doc) {
      await this.goneFromApp(st);
      return;
    }
    if (doc.createdAt && st.epoch && doc.createdAt !== st.epoch) {
      await this.stop(st, 'the copy in the app was replaced by another note under the same id');
      return;
    }
    if (st.watch && !(await this.lateSave(st))) return;
    // A save into the earlier file is still settling: the note waits for it, comments.json with it, so a comment saved
    // with that save goes up with its markers.
    if (st.watch?.placed && asideText(st.watch.aside) !== null && hashOf(asideText(st.watch.aside)!) !== st.watch.hash) return;
    // A request goes only to the copy it was made for, as the app has it now, not as a listing had it.
    if (st.pending && !live) return this.#syncNote(st, await this.remote.doc(st.docId), true);
    if (st.pending) {
      await this.send(st);
      if (st.stopped || st.pending) return;
    }
    const S = await this.remote.export(st.docId);
    if (S === null) {
      await this.goneFromApp(st);
      return;
    }
    st.epoch ||= doc.createdAt;
    // A comment made in the app moves only this time, not updatedAt. Both are taken as seen once the pass is done
    // with them: one that fails (a rate limit) looks again.
    const commented = (doc.commentsAt ?? 0) !== (st.seenCommentsAt ?? 0);
    const seen = { seenUpdatedAt: doc.updatedAt, seenCommentsAt: doc.commentsAt };
    if (/[\r\n]/.test(doc.title)) {
      await this.stop(st, 'the note\'s title in the app holds a line break, which a file\'s title line cannot');
      return;
    }
    let read: { F: string; side: Sidecar; raw: string } | null;
    try {
      read = this.#readOwn(st);
    } catch (error) {
      if (error instanceof Stop) throw error;
      // Gone for a moment (moved, or set aside by a write cut short): the next pass finds it.
      if (!lstatOf(join(this.root, st.rel))) return;
      await this.stop(st, 'the file could not be read');
      return;
    }
    // The path holds another note now: the next pass finds where this one went.
    if (!read) return;
    const early = st.earlier?.text;
    const F = early ?? read.F;
    // An earlier save goes up with the comments as agreed: comments.json now is the file's, and goes up after it.
    const side: Sidecar = early === undefined ? read.side : { state: 'read', value: this.#agreed(st) ?? {}, hash: '\u0000' };
    this.#readNow.set(st.docId, read.F);
    const fileTitle = parseMoss(F).title;
    if (st.stopped) {
      if (st.stopped.kind === 'twice' || !(await sameMeaning(await this.convert(F, true), S, this.convert)) || (fileTitle !== undefined && doc.title !== '' && fileTitle !== doc.title)) {
        this.save(st);
        return;
      }
      this.notice(st, 'resumed', 'the file and the app hold the same text again; the note syncs again');
      if (st.stopped.comment) await this.remote.resolveComment(st.docId, st.stopped.comment).catch(() => undefined);
      st.stopped = undefined;
      st.known.push({ file: F, server: S, from: 'file' });
      Object.assign(st, { agreedFile: F, agreedServer: S, title: fileTitle, seenTitle: doc.title });
      this.#stamp(st, F);
      Object.assign(st, seen);
      this.save(st);
      return;
    }
    // A title both sides changed, each its own way, stops the note; one side's goes to the other.
    // An old save that puts back an earlier title: the recent title stays, on both sides.
    const earlier = new Set(st.known.slice(0, -1).map((k) => parseMoss(k.file).title).filter((t) => t !== st.title));
    const titleBack = fileTitle !== undefined && fileTitle !== st.title && earlier.has(fileTitle);
    const fileRenamed = fileTitle !== undefined && fileTitle !== st.title && !titleBack;
    const appRenamed = doc.title !== st.seenTitle && doc.title !== '' && doc.title !== st.title;
    if (fileRenamed && appRenamed && doc.title !== fileTitle) {
      await this.stop(st, 'the note was renamed on both sides, "' + fileTitle + '" on the Mac and "' + doc.title + '" in the app; pick one and give both the same name');
      return;
    }
    if (this.#agreed(st) === null) {
      await this.stop(st, 'the comments both sides last agreed on could not be read from the sync\'s own records');
      return;
    }
    const pushes = F !== st.agreedFile || (early === undefined && this.#commentsChanged(st, side));
    const served = S !== st.agreedServer;
    // What goes either way goes with the app's copy and title as they are now.
    if ((pushes || served || appRenamed) && !live) {
      const now = await this.remote.doc(st.docId);
      if (!now || now.createdAt !== doc.createdAt || now.title !== doc.title) return this.#syncNote(st, now, true);
    }
    // Before the first copy is complete, only what she confirmed goes up, as she confirmed it.
    if (pushes) this.checkConfirmed(st.rel, early ?? read.raw);
    if (pushes) {
      if (fileRenamed && fileTitle) {
        await this.remote.rename(st.docId, fileTitle);
        st.title = fileTitle;
        st.seenTitle = fileTitle;
      }
      await this.fileToServer(st, F, S, side);
    } else if (served && early === undefined) await this.serverToFile(st, S);
    if (early !== undefined) {
      // The earlier save is in, or was the agreed text already: the file goes up next.
      if (st.earlier && !st.pending && !st.stopped) {
        if (st.earlier.after) Object.assign(st, { agreedFile: st.earlier.after.file, agreedServer: st.earlier.after.server });
        st.earlier = undefined;
        this.#tookEarlier.add(st.docId);
      }
      this.save(st);
      return;
    }
    // The app's comments are seen only once they are in comments.json.
    if (!pushes && (served || commented) && !st.stopped && !(await this.takeComments(st, side))) seen.seenCommentsAt = st.seenCommentsAt;
    const sig = commentsSig(this.root, st.rel);
    if (!st.stopped && !st.pending && !this.#commentsChanged(st, readComments(this.root, st.rel))) st.commentsSig = sig;
    if (!st.stopped && titleBack && st.title !== undefined) {
      this.notice(st, 'stopped', 'the file put back an earlier title; the note keeps "' + st.title + '"');
      await this.titleToFile(st, st.title);
    }
    if (!st.stopped && appRenamed && !fileRenamed) await this.titleToFile(st, doc.title);
    else if (!st.stopped && appRenamed) st.seenTitle = doc.title;
    Object.assign(st, seen);
    this.save(st);
  }

  async goneFromApp(st: NoteState): Promise<void> {
    st.gone = 'deleted from the app';
    this.notice(st, 'deleted', 'deleted from the app, or no longer there; the file is kept and nothing syncs it any more');
    this.save(st);
  }

  /**
   * A file save goes up. B: the last agreed text; X: the file's server form. Put-backs keep her text and, with any
   * clash, become one suggestion of the file's version; so does a save the put-back check runs out of time on.
   */
  async fileToServer(st: NoteState, F: string, S: string, side: Sidecar): Promise<void> {
    this.versions.save(st.docId, withEndings(st.agreedFile, this.raw(st.rel)));
    const B = st.agreedServer;
    // The newlines after the last block are the app's (empty paragraphs it keeps there): a file cannot hold them.
    // Only what the file's save changes counts: a passage that differs from the agreed text in layout alone (the app's
    // export spells it its own way) keeps the agreed spelling, and is neither sent nor taken as a put-back.
    const X = await meaningful(B, withTail(await this.convert(F, true), B), this.convert);
    if (X === B && !this.#commentsChanged(st, side)) {
      st.known.push({ file: F, server: X, from: 'file' });
      st.agreedFile = F;
      this.#stamp(st, F);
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
    const all = () => lineDiff(B.split('\n'), X.split('\n')).hunks.map((h) => ({ a0: h.a0, a1: h.a1, kind: 'putback' as const }));
    let forced: Forced[];
    if (restored) forced = all();
    else if (this.fault === 'no-put-back-guard') forced = [];
    else {
      const found = putBacks(st.known, B, X, RECENT);
      forced = found === 'over' ? all() : found;
    }
    // Her words go up where the file puts a passage back, as clean text: the new threads' markers go up with the next
    // save. Otherwise the file's text goes up with its markers, beside its comments.json and the agreed one.
    const putBack = forced.length > 0;
    // The push goes in the server's spelling, the comment markers carried onto it, so the server stores it as sent.
    const next = putBack ? merge3(B, B, X, forced).M : carryMarkers(markedText(F, side.value), X);
    st.pending = {
      op: opId(), kind: 'push', base: B, next, file: F, X, B, epoch: st.epoch, comments: stable(side.value), baseComments: st.agreedComments ?? '{}',
      sidecar: { ...side, value: {} }, ...(putBack ? { deferNew: true } : {}),
    };
    this.save(st);
    await this.send(st);
  }

  /** Sends the pending request (again, after a stop: the same request under the same op id) and goes on from its answer. */
  async send(st: NoteState): Promise<void> {
    const p = st.pending!;
    // Never to another copy made under the same id since the request was made.
    if (p.epoch && st.epoch && p.epoch !== st.epoch) {
      await this.stop(st, 'the copy in the app was replaced by another note under the same id');
      return;
    }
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
    // A difference in layout alone is no suggestion.
    if (T !== S2 && !(await sameMeaning(T, S2, this.convert))) {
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
    this.#stamp(st, p.file);
    // A save from an aside, older than the file our own write left there: the agreed texts are that write's again, and
    // the server's changes since go into the file over it.
    const after = st.earlier?.after;
    if (st.earlier && p.file === st.earlier.text) {
      if (after) Object.assign(st, { agreedFile: after.file, agreedServer: after.server });
      st.earlier = undefined;
      this.#tookEarlier.add(st.docId);
      this.save(st);
      return;
    }
    this.save(st);
    if (S2 !== p.X) await this.serverToFile(st, S2);
    const answer = this.#answers.get(st.docId);
    this.#answers.delete(st.docId);
    // No answer (sent again after a stop, or op-done): the comments are read from the server, the held ones kept.
    if (p.comments !== undefined && !p.deferNew && !st.stopped) await this.takeComments(st, p.sidecar ?? readComments(this.root, st.rel), answer);
  }

  /**
   * The server's comments go to the file: comments.json is written over the copy that was read (never over one changed
   * since, nor one that could not be read), and the server's markers are moved onto the file's own text when both still
   * hold the agreed text; a held comment's markers stay where the file has them. The comments are agreed only once
   * comments.json holds them. answer: the push's; without its files (a pull, or a push sent again after the note moved
   * on) they are read from the server.
   */
  async takeComments(st: NoteState, read: Sidecar, answer?: { moss?: MossFiles; held?: { id: string }[] }): Promise<boolean> {
    const moss = answer?.moss ?? (await this.remote.moss(st.docId));
    if (!moss) return false;
    if (answer) st.heldComments = answer.held?.length ? answer.held.map((h) => h.id) : undefined;
    const now = readComments(this.root, st.rel);
    // A pushed answer already keeps the held entries as the file has them; a read copy does not hold them.
    const value = answer?.moss ? moss.comments : withHeld(moss.comments, now.value, st.heldComments);
    const next = stable(value);
    let written = stable(now.value) === next || (read.state === 'missing' && next === '{}');
    if (!written && this.ownsPath(st)) written = writeComments(this.root, st.rel, read, value) && this.ownsPath(st);
    if (!written) {
      // comments.json changed meanwhile, or the folder holds another note now: what both sides agreed on stays, and
      // the file's comments go up with the next save.
      this.save(st);
      return false;
    }
    st.agreedComments = next;
    if (moss.base === st.agreedServer) {
      let F: string | null = null;
      try {
        F = this.#readOwn(st)?.F ?? null;
      } catch (error) {
        if (error instanceof Stop) throw error;
      }
      // A pushed answer places the held comments' markers where the file has them; a read copy knows nothing of them.
      const G = F === st.agreedFile ? withServerMarkers(F, moss, answer?.moss ? new Set() : new Set(st.heldComments)) : null;
      if (F !== null && G !== null && G !== F && withTail(await this.convert(G, true), '') === withTail(await this.convert(F, true), '')) await this.#write(st, F, G, st.agreedServer);
    }
    this.save(st);
    return true;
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

  #readStat = new Map<string, { text: string; mtimeMs: number; size: number; ino: number; sig: string }>();

  /**
   * Records the file's time, size and identity as agreed. read: the agreed file is a text the sync read, so the stat
   * is the one taken at that read (none when it was read before a restart, so the next pass reads it again).
   */
  #stamp(st: NoteState, read?: string): void {
    if (read !== undefined) {
      const at = this.#readStat.get(st.docId);
      Object.assign(st, at && at.text === read ? { agreedMtime: at.mtimeMs, agreedSize: at.size, agreedIno: at.ino } : { agreedMtime: 0, agreedSize: -1, agreedIno: -1 });
      return;
    }
    try {
      const s = lstatSync(join(this.root, confined(this.root, st.rel)));
      st.agreedMtime = s.mtimeMs;
      st.agreedSize = s.size;
      st.agreedIno = s.ino;
    } catch {
      // Gone: the next pass finds it.
    }
  }

  /**
   * Whether a note needs no look: its file's and comments.json's time, size and identity, its pictures' and its
   * listing are as agreed. Only stats; no read, no request.
   */
  unchanged(st: NoteState, doc: RemoteDoc | undefined): boolean {
    if (!doc || st.pending || st.watch || st.earlier || st.mediaRetry?.length || st.heldPictures?.length) return false;
    if (doc.updatedAt !== st.seenUpdatedAt || (doc.commentsAt ?? 0) !== (st.seenCommentsAt ?? 0) || doc.title !== st.seenTitle || (st.epoch && doc.createdAt !== st.epoch)) return false;
    const s = lstatOf(join(this.root, st.rel));
    if (!s || s.mtimeMs !== st.agreedMtime || s.size !== st.agreedSize || s.ino !== st.agreedIno || commentsSig(this.root, st.rel) !== (st.commentsSig ?? '')) return false;
    const dir = join(this.root, st.rel, '..', 'assets');
    for (const [name, m] of Object.entries(st.media ?? {})) {
      const p = lstatOf(join(dir, name));
      if (!p || p.size !== m.size || p.mtimeMs !== m.mtimeMs) return false;
    }
    // A picture the note uses that was missing: its arrival is looked at.
    for (const name of st.mediaAwaited ?? []) if (lstatOf(join(dir, name))) return false;
    // And the server is asked again for them once a minute, for a day.
    if (st.mediaAwaited?.length && Date.now() - (st.mediaAwaitedAt ?? 0) >= AWAIT_RETRY_MS) return false;
    return true;
  }

  /** Writes title into the file's title line: only the title line, never a heading in the body. */
  async titleToFile(st: NoteState, title: string): Promise<void> {
    const F = st.agreedFile;
    const F2 = withTitle(F, title);
    if (F2 === null || F2 === F) {
      st.seenTitle = title;
      if (F2 === F) st.title = title;
      return;
    }
    if (!(await sameMeaning(await this.convert(F2, true), st.agreedServer, this.convert))) {
      st.seenTitle = title;
      await this.stop(st, 'the title "' + title + '" would change the note\'s text when written into the file');
      return;
    }
    // Not written (a watch still running, or a save came in): the app's title is looked at again.
    if (await this.#write(st, F, F2, st.agreedServer)) Object.assign(st, { title, seenTitle: title });
  }

  /** Writes the server's changes into the file, passage by passage, only over the text last agreed. */
  async serverToFile(st: NoteState, V: string): Promise<void> {
    const fault = this.fault === 'cut-neighbours' || this.fault === 'extra-line' ? this.fault : '';
    const wb = await writeBack(st.agreedFile, st.agreedServer, V, true, this.convert, fault);
    let file: string | null = wb.ok ? wb.file : null;
    if (!file) {
      // The whole note in the file's form, its title line kept: used only when it converts back exactly, and when the
      // file holds no comment's markers, which it would drop.
      // It ends as the file ends.
      const whole = withTail(renderMoss(V, st.title ?? parseMoss(st.agreedFile).title ?? '', []), st.agreedFile);
      if (!parseMoss(st.agreedFile).markers.length && (await sameMeaning(await this.convert(whole, true), V, this.convert))) file = whole;
    }
    if (file === null) {
      await this.stop(st, 'the app\'s changes could not be written into the file exactly (' + (wb.ok ? '' : wb.reason) + ')');
      return;
    }
    if (file === st.agreedFile) {
      // The server's change was layout alone: the file stays, and the agreed server text is the server's.
      st.known.push({ file, server: V, from: 'server' });
      st.agreedServer = V;
      this.save(st);
      return;
    }
    await this.#write(st, st.agreedFile, file, V);
  }

  /**
   * Writes file over the note's file when it still holds expected, and agrees on it with server once it reads back as
   * written; answers whether it did. A write that would drop a held comment's markers stops the note. The swap leaves the
   * earlier file aside, watched for a late save into it; a save that came in between is taken as the next save.
   */
  async #write(st: NoteState, expected: string, file: string, server: string | null): Promise<boolean> {
    const lost = heldLost(expected, file, st.heldComments ?? []);
    if (lost) {
      await this.stop(st, 'writing the app\'s changes into the file would drop the place of a comment the app does not hold (' + lost + ')');
      return false;
    }
    if (!this.ownsPath(st)) return false;
    // A write while the last one's earlier file is still watched: that watch goes on, now over this write.
    const chained = st.watch?.placed ? st.watch : undefined;
    let raw: string;
    try {
      raw = this.raw(st.rel);
    } catch {
      return false;
    }
    const prior = { file: st.agreedFile, server: st.agreedServer };
    // A change to the file alone (server null) agrees on nothing: the next sync sends it.
    st.watch = { aside: '', hash: hashOf(raw), until: 0, wrote: file, prior, next: server === null ? prior : { file, server }, ...(server === null ? { fileOnly: true } : {}) };
    const done = swapFile(this.root, st.rel, file, expected, (aside) => {
      st.watch!.aside = aside;
      this.save(st);
    }, (step) => this.hook?.(STEP[step], st.rel), () => this.ownsPath(st));
    if (done.result === 'changed') {
      st.watch = chained;
      this.save(st);
      return false;
    }
    let back: string | null = null;
    try {
      back = done.result === 'written' ? norm(readRaw(this.root, st.rel)) : null;
    } catch {
      // Replaced again already.
    }
    if (done.result === 'written') {
      this.writes++;
      this.onWrite?.(st.rel);
    }
    if (!this.ownsPath(st)) {
      // The folder holds another note since the swap: its file goes back, and nothing is taken as this note's.
      st.watch = chained;
      if (done.aside && back === file) {
        try {
          renameSync(done.aside, join(this.root, st.rel));
        } catch {
          // Moved on again: the next scan keeps the aside with the versions of the note the folder holds.
        }
      }
      this.save(st);
      return false;
    }
    if (back !== file) {
      // Ours did not stand (a save took the place first): the save displaced before it is the next one.
      if (done.displaced !== undefined) this.#takeEarlier(st, done.displaced);
      st.watch = chained;
      this.save(st);
      if (done.aside) this.versions.keep(st.docId, done.aside);
      return false;
    }
    if (server !== null) {
      st.agreedFile = file;
      st.agreedServer = server;
      st.known.push({ file, server, from: 'server' });
      this.#stamp(st);
    }
    if (chained) {
      // The earlier file stays watched; this write's aside holds the sync's own last write, kept with the versions.
      st.watch = { ...chained, wrote: file, next: server === null ? chained.next : { file, server }, fileOnly: chained.fileOnly && server === null ? true : undefined };
      if (done.displaced !== undefined) {
        // A save onto the sync's last write came in between: it goes back in place, against that write.
        this.versions.save(st.docId, done.displaced);
        Object.assign(st, { agreedFile: chained.next.file, agreedServer: chained.next.server });
        // A late save into the earlier file then finds the file changed, and is kept with the versions.
        st.watch = { ...st.watch, next: chained.next };
        this.#putBack(st, done.displaced, file);
      }
      this.save(st);
      this.versions.keep(st.docId, done.aside!);
      return done.displaced === undefined;
    }
    // A save that came in between is in the aside: it is taken once the watch is over, whole, as a late save.
    st.watch = { ...st.watch, aside: done.aside!, placed: true, until: this.now() + LATE_SAVE_MS };
    this.versions.link(st.docId, done.aside!);
    this.save(st);
    if (this.fault !== 'no-late-check') await this.lateSave(st);
    return server === null ? !st.stopped && !st.earlier : st.agreedFile === file;
  }

  /** Writes next over the note's file when it holds expected, agreeing on nothing: the next sync sends the change. */
  rewrite(st: NoteState, expected: string, next: string): Promise<boolean> {
    return this.#write(st, expected, next, null);
  }

  /**
   * Puts a save of hers back in place of the sync's own write of the file alone (over: that write's text). The aside
   * this leaves holds the sync's write, kept with the versions.
   */
  #putBack(st: NoteState, text: string, over: string): void {
    const done = swapFile(this.root, st.rel, norm(text), over, () => {}, (step) => this.hook?.(STEP[step], st.rel));
    if (done.aside) this.versions.keep(st.docId, done.aside);
  }

  /** A save the sync found aside: it goes up next, against what was agreed before; after, when given, is agreed then. */
  #takeEarlier(st: NoteState, text: string, after?: { file: string; server: string }): void {
    const w = st.watch;
    if (w) Object.assign(st, { agreedFile: w.prior.file, agreedServer: w.prior.server });
    st.earlier = { text: norm(text), ...(after ? { after } : {}) };
    this.versions.save(st.docId, text);
    this.notice(st, 'late save', 'a save into the earlier file came in as the sync replaced it; it is the next save');
  }

  /**
   * The watched earlier file: a late save into it is the next save, taken while the file still holds what the sync
   * wrote; once the watch is over it goes to the saved versions. Answers false when the note stopped.
   */
  async lateSave(st: NoteState): Promise<boolean> {
    const w = st.watch!;
    // The note's folder may have moved (a rename in Moss) with the aside in it.
    const beside = join(this.root, st.rel, '..', basename(w.aside));
    if (asideText(w.aside) === null && asideText(beside) !== null) w.aside = beside;
    // Taken once the watch is over, so a program still writing into the earlier file is taken whole.
    if (this.now() < w.until) return true;
    const now = asideText(w.aside);
    if (now !== null && hashOf(now) !== w.hash) {
      let file: string | null = null;
      try {
        file = norm(this.raw(st.rel));
      } catch {
        // Gone: handled below as a changed file.
      }
      this.versions.save(st.docId, now);
      const after = { file: w.wrote, server: w.next.server };
      if (file === w.wrote) {
        // A late save over a write of the picture names alone, or one with comment markers of its own, goes back in
        // place and up as an ordinary save; any other goes up first, before the file.
        if (w.fileOnly || markersOf(now) !== markersOf(w.prior.file)) {
          Object.assign(st, { agreedFile: w.prior.file, agreedServer: w.prior.server });
          this.#putBack(st, now, file);
          this.notice(st, 'late save', 'a save into the earlier file came in as the sync replaced it; it is back in place, and goes up');
        } else this.#takeEarlier(st, now, after);
      }
      st.watch = undefined;
      if (file !== w.wrote) {
        // The stop is recorded before the aside goes, so a second stop between the two still lists it.
        await this.stop(st, 'a program wrote into the earlier file after the sync replaced it, and the file changed since; the earlier one is kept in the saved versions');
        rmSync(w.aside, { force: true });
        return false;
      }
      // Recorded before the aside goes: a stop between the two finds the save in the journal.
      this.save(st);
      rmSync(w.aside, { force: true });
    } else {
      // The saved versions hold it already, by a link.
      st.watch = undefined;
      this.save(st);
      rmSync(w.aside, { force: true });
    }
    this.save(st);
    return true;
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
    for (const n of this.notes.values()) if (n.rel === rel && !n.gone) return n;
    return undefined;
  }

  #saveCreating(): void {
    writeAtomic(join(this.stateDir, 'creating.json'), JSON.stringify([...this.creating]));
  }
}

/** A text's comment markers, in order: a save that added or moved one carries a comment's place. */
const markersOf = (text: string): string => parseMoss(norm(text)).markers.map((m) => m.token).join('\n');

/** The first held comment whose markers the file has and next would not; null when none. */
function heldLost(file: string, next: string, held: readonly string[]): string | null {
  if (!held.length) return null;
  const tokens = new Set(parseMoss(next).markers.map((m) => m.token));
  for (const marker of parseMoss(file).markers) {
    const id = held.find((h) => marker.token.includes(h));
    if (id !== undefined && !tokens.has(marker.token)) return id;
  }
  return null;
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

const readOr = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

function parseOr<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

const readJson = <T>(path: string): T | null => {
  const text = readOr(path);
  return text === null ? null : parseOr<T>(text);
};

/** Writes a state file whole: a reader never sees half of it; durable, flushed first, so a stop after it loses none of it. */
function writeAtomic(path: string, text: string, durable = true): void {
  const temp = path + '.' + randomUUID().slice(0, 8) + '.tmp';
  writeNew(temp, text, durable);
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
