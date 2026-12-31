// The notes sync as a service: one folder, one writer, one queue, run until stopped. File events, the server's
// changes and the full pass only put work in the queue; one loop takes it, one note at a time. The server is asked
// for the notes changed since its last answer every 2 seconds while anything changed in the last 5 minutes, every 10
// otherwise: a note is synced one quiet second after its last change there, or at once when the app says she left it.
// A file save, or a change to one of its pictures, is read half a second after the last write to it. A full pass every
// few minutes finds new, moved and deleted notes, and notes moved, shared or put in the Trash in the app, which the
// changed-since listing does not show; it looks only at each file's size, time and identity, not its text. The sync's
// own writes and pushes do not set off another sync: a note whose files and listing are as agreed is passed over.
// A rate limit holds only the notes it met; the others go on.
import { existsSync, lstatSync, readFileSync, watch as watchFs, type FSWatcher, writeFileSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { ASSET_DIR } from '@moss-multi/protocol/media';

/** The pictures folder's own name, as a path segment. */
const ASSET_FOLDER = ASSET_DIR.endsWith('/') ? ASSET_DIR.slice(0, -1) : ASSET_DIR;
import type { Api } from '../api.ts';
import { noteMedia } from '../media.ts';
import { mediaRefs } from '../workspace.ts';
import { CliError } from '../errors.ts';
import { RateLimited } from '../sync.ts';
import type { FolderLock } from './folder.ts';
import { type MediaTally, patientMedia, tallyLine } from './media-wait.ts';
import type { RemoteDoc } from './remote.ts';
import type { Known } from './lines.ts';
import { AWAIT_FOR_MS, type NoteState, type NotesSync, Stop } from './service.ts';

/** How often the server is asked for the notes changed since its last answer, while anything changed lately. */
export const POLL_MS = 2_000;
/** How often once nothing changed for BUSY_MS. */
export const IDLE_POLL_MS = 10_000;
export const BUSY_MS = 5 * 60_000;
/**
 * How often the whole folder and the full listing are passed over: what the changed-since listing misses (a note
 * moved, shared or put in the Trash in the app without an edit) is found within this long.
 */
export const FULL_PASS_MS = 5 * 60_000;

export interface ServiceOptions {
  sync: NotesSync;
  /** For the media step; none is run without it. */
  client?: Api;
  signal?: AbortSignal;
  /** The folder's lock: a pass that finds it taken stops the service. */
  lock?: FolderLock;
  /** The wait after the last server change while she is still in the note. */
  debounceMs?: number;
  /** The wait after the last write to a file. */
  fileDebounceMs?: number;
  pollMs?: number;
  idlePollMs?: number;
  /** A full pass over the folder. */
  scanMs?: number;
  /** The server's changed-since listing; remote.changed() when absent. A row's leftAt is when the app last said she left the note. */
  changes?: (since: number | null) => Promise<{ docs: Map<string, RemoteDoc & { leftAt?: number }>; next: number }>;
  log?: (line: string) => void;
  /** The wait for the upload limit; a timer when absent. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** A monotonic clock; performance.now() when absent. */
  now?: () => number;
}

/** A full pass in the queue. */
const PASS = '\u0000pass';

export class NotesService {
  readonly sync: NotesSync;
  readonly options: ServiceOptions;
  #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #queue: string[] = [];
  #busy = false;
  #idle: (() => void)[] = [];
  /** Each note's row as the server last listed it. */
  #seen = new Map<string, RemoteDoc & { leftAt?: number }>();
  #since: number | null = null;
  #watcher: FSWatcher | null = null;
  /** Notes a rate limit holds, until when. */
  #parked = new Map<string, number>();
  #lastChange: number;
  readonly #now: () => number;
  /** The pictures brought in since the start, for the log. */
  readonly media: MediaTally = { startedAt: Date.now(), uploaded: 0, lastAt: null, waits: 0, waitedMs: 0 };
  #logged = 0;
  /** Set when a note's sync stopped the service (the folder changed past what was confirmed). */
  stopped: Stop | null = null;
  readonly #client: Api | undefined;
  /** The pictures whose requests failed for a passing reason in the media step running now. */
  readonly #passing = new Set<string>();

  constructor(options: ServiceOptions) {
    this.sync = options.sync;
    this.options = options;
    this.#now = options.now ?? (() => performance.now());
    this.#lastChange = this.#now();
    this.#client = options.client && patientMedia(options.client, this.media, { signal: options.signal, sleep: options.sleep, onPassing: (name) => this.#passing.add(name) });
    const raw = options.client;
    if (raw) {
      this.sync.picturesFirst = async (st, added) => {
        const taken = new Set<string>();
        const once = patientMedia(raw, this.media, { signal: options.signal, patient: false, onUpload: (name) => taken.add(name) });
        const served = this.served(st);
        try {
          const step = await noteMedia({ root: this.sync.root, client: once, signal: options.signal, download: false, upload: true, record: st.media ?? {}, sends: (name) => added.has(name) && !served.has(name) }, st.docId, st.rel);
          st.media = step.record;
          for (const r of step.results) if (r.action === 'failed') this.sync.notice(st, 'media', r.message ?? 'a media file did not sync');
          return new Set();
        } catch (error) {
          if (!(error instanceof CliError && error.status === 429)) throw error;
          return new Set([...added].filter((name) => !taken.has(name)));
        }
      };
    }
  }

  /** Media names only text from the server ever used: downloaded, never sent from here. */
  served(st: NoteState): Set<string> {
    // A name is the server's when a text from the server brought it first; one the file named first stays the file's,
    // even after a pull whose text holds it too.
    const first = new Map<string, Known['from']>();
    for (const k of st.known) for (const ref of mediaRefs(k.file)) if (!first.has(ref.name)) first.set(ref.name, k.from);
    return new Set([...first].filter(([, from]) => from === 'server').map(([name]) => name));
  }

  /** One note: body, then media, then the comments step; nothing when its files and listing are as agreed. */
  async one(st: NoteState): Promise<void> {
    const row = this.#seen.get(st.docId);
    if (row && this.sync.unchanged(st, row)) return;
    await this.sync.syncNote(st, row);
    await this.after(st);
    this.#watchLate(st);
  }

  /** A note whose earlier file is watched for a late save is looked at again once the watch is over. */
  #watchLate(st: NoteState): void {
    if (!st.watch) return;
    const wait = Math.max(0, st.watch.until - this.sync.now()) + 100;
    setTimeout(() => this.schedule(st.docId, 'file'), wait).unref?.();
  }

  /** The media step, after the note's body; none for a note that stopped or is gone. */
  async after(st: NoteState): Promise<void> {
    if (st.gone || st.stopped) return;
    const client = this.#client;
    if (!client) return;
    // Its folder holds another note now (moved, and another put in its place): the next scan finds where it went.
    if (!this.sync.ownsPath(st)) return;
    const served = this.served(st);
    // Before the first copy is complete, a picture she did not confirm, or changed since, stops the sync before it is sent.
    if (!this.sync.copied) {
      for (const ref of mediaRefs(this.sync.read(st.rel))) {
        const rel = join(dirname(st.rel), ASSET_DIR, ref.name);
        const known = st.media?.[ref.name];
        if (served.has(ref.name) || !existsSync(join(this.sync.root, rel))) continue;
        const s = lstatSync(join(this.sync.root, rel));
        if (known && known.size === s.size && known.mtimeMs === s.mtimeMs) continue;
        this.sync.checkConfirmed(rel, readFileSync(join(this.sync.root, rel)));
      }
    }
    this.#passing.clear();
    const rel = st.rel;
    const step = await noteMedia({ root: this.sync.root, client, signal: this.options.signal, download: true, upload: true, newNames: true, record: st.media ?? {}, fromServer: (name) => served.has(name), owns: () => this.sync.ownsPath(st) && st.rel === rel, write: (next, expected) => this.sync.rewrite(st, expected, next) }, st.docId, st.rel);
    // The folder changed hands during the step: what it found is not this note's.
    if (!this.sync.ownsPath(st) || st.rel !== rel) return;
    st.media = step.record;
    // Pictures neither here nor on the server are asked for again once a minute; after a day they are listed instead.
    const awaited = step.missing.filter((name) => !step.record[name]);
    const now = Date.now();
    st.mediaAwaitedSince = awaited.length ? (st.mediaAwaitedSince ?? now) : undefined;
    st.mediaAwaitedAt = awaited.length ? now : undefined;
    const late = awaited.length > 0 && now - st.mediaAwaitedSince! >= AWAIT_FOR_MS;
    st.mediaAwaited = awaited.length && !late ? awaited : undefined;
    // A transfer that failed for a passing reason is tried again every pass until it is in; one the server refused for
    // good is listed.
    const retry: string[] = [];
    const refused: { name: string; why: string }[] = [];
    for (const r of step.results) {
      if (r.action !== 'failed') continue;
      const name = basename(r.file);
      if (this.#passing.has(name) || /tried again|next sync/.test(r.message ?? '')) retry.push(name);
      else {
        refused.push({ name, why: r.message ?? 'it did not sync' });
        this.sync.notice(st, 'media', r.message ?? 'a media file did not sync');
      }
    }
    if (late) {
      for (const name of awaited) refused.push({ name, why: 'the note uses it, and it was neither in the folder nor on the server for a day; it is not looked for any more' });
      this.sync.notice(st, 'media', 'a picture the note uses never arrived, here or on the server, and is no longer looked for');
    }
    st.mediaRetry = retry.length ? retry : undefined;
    st.mediaRefused = refused.length ? refused.slice(0, 100) : undefined;
    this.sync.save(st);
    // The file now references the names the server gave, or lines waited for their pictures: they go up now.
    if (step.renames.size > 0 || st.heldPictures?.length) await this.sync.syncNote(st);
  }

  /** A full pass: new, moved and gone notes, and each note that changed (every note when not quick). */
  async pass(quick = false): Promise<void> {
    if (this.options.lock && !this.options.lock.held()) throw new Stop('another notes sync took this folder\'s lock, so this one stopped');
    const start = firstCopyStart(this.sync.stateDir, this.media.startedAt);
    for (const st of await this.sync.round(quick)) {
      if (this.#isParked(st.docId)) continue;
      try {
        await this.after(st);
      } catch (error) {
        if (!(error instanceof RateLimited || (error instanceof CliError && error.status === 429))) throw error;
        this.#park(st.docId, error instanceof RateLimited ? error.retryAfterSec : (error.retryAfterSec ?? 60));
      }
      this.#watchLate(st);
    }
    for (const [docId, sec] of this.sync.limited) this.#park(docId, sec);
    this.sync.limited.clear();
    if (this.media.uploaded !== this.#logged) {
      this.#logged = this.media.uploaded;
      this.options.log?.(tallyLine(this.media));
    }
    if (start !== null) this.firstCopy(start);
  }

  /**
   * Once every note of the folder is on the server and every picture it uses is in (or listed, refused for another
   * reason): one line in the log, and the same in the state dir for notes status. A note that could not be copied for
   * a passing reason (the network, say) keeps it from being complete.
   */
  firstCopy(startedAt: number): FirstCopy | null {
    const scan = this.sync.scan();
    if (!scan.complete || this.sync.retrying.size || this.sync.limited.size) return null;
    const files = scan.files;
    const states = [...files].map(([id, rel]) => ({ st: this.sync.notes.get(id), rel }));
    if (states.some(({ st, rel }) => (!st && !this.sync.unsynced.has(rel)) || st?.gone || st?.heldPictures?.length || st?.mediaRetry?.length)) return null;
    const notes = states.filter((x) => x.st).map((x) => x.st);
    const pictureFailures = notes.reduce((n, st) => n + (st!.mediaRefused?.length ?? 0), 0);
    const pictures = new Set<string>();
    for (const st of notes) {
      for (const ref of mediaRefs(this.sync.read(st!.rel))) {
        const rel = join(dirname(st!.rel), ASSET_DIR, ref.name);
        try {
          if (lstatSync(join(this.sync.root, rel)).isFile()) pictures.add(rel);
        } catch {
          // A picture the note names but the folder lacks is not one to bring in.
        }
      }
    }
    const at = Date.now();
    const done: FirstCopy = { at, notes: notes.length, pictures: Math.max(0, pictures.size - pictureFailures), tookMs: at - startedAt, waiting: this.sync.waiting().length };
    writeFileSync(join(this.sync.stateDir, FIRST_COPY), JSON.stringify(done) + '\n');
    this.options.log?.(firstCopyLine(done));
    return done;
  }

  schedule(docId: string, why: 'change' | 'leave' | 'file'): void {
    const st = this.sync.notes.get(docId);
    if (!st || st.gone) return;
    this.#lastChange = this.#now();
    clearTimeout(this.#timers.get(docId));
    this.#timers.delete(docId);
    if (why === 'leave') {
      this.#enqueue(docId);
      return;
    }
    const wait = why === 'file' ? (this.options.fileDebounceMs ?? 500) : (this.options.debounceMs ?? 1000);
    this.#timers.set(docId, setTimeout(() => {
      this.#timers.delete(docId);
      this.#enqueue(docId);
    }, wait));
  }

  #enqueue(item: string): void {
    if (!this.#queue.includes(item)) this.#queue.push(item);
    void this.#drain();
  }

  #isParked(docId: string): boolean {
    const until = this.#parked.get(docId);
    if (until === undefined) return false;
    if (this.#now() < until) return true;
    this.#parked.delete(docId);
    return false;
  }

  /** A note the rate limit met waits out its retry-after; the others go on meanwhile. */
  #park(docId: string, sec: number): void {
    const ms = Math.max(1, sec) * 1000;
    this.#parked.set(docId, this.#now() + ms);
    const t = setTimeout(() => {
      this.#timers.delete('park:' + docId);
      this.#parked.delete(docId);
      this.#enqueue(docId);
    }, ms);
    t.unref?.();
    this.#timers.set('park:' + docId, t);
  }

  /** The one loop: notes and full passes, one at a time, in order. */
  async #drain(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      while (this.#queue.length && !this.options.signal?.aborted) {
        const item = this.#queue.shift()!;
        if (item === PASS) {
          try {
            await this.pass(true);
          } catch (error) {
            if (error instanceof Stop) {
              this.stopped = error;
              break;
            }
            this.options.log?.('notes sync: ' + (error instanceof Error ? error.message : String(error)));
          }
          continue;
        }
        const st = this.sync.notes.get(item);
        if (!st || this.#isParked(item)) continue;
        try {
          await this.one(st);
        } catch (error) {
          if (error instanceof Stop) {
            this.stopped = error;
            break;
          }
          if (error instanceof RateLimited) {
            this.#park(st.docId, error.retryAfterSec);
            continue;
          }
          this.options.log?.('notes sync: ' + st.rel + ': ' + (error instanceof Error ? error.message : String(error)));
        }
      }
    } finally {
      this.#busy = false;
      if (!this.#queue.length && ![...this.#timers.keys()].some((k) => !k.startsWith('park:'))) for (const f of this.#idle.splice(0)) f();
    }
  }

  /** Resolves once nothing is queued, waiting (a rate limit aside) or running. */
  idle(): Promise<void> {
    if (!this.#busy && !this.#queue.length && ![...this.#timers.keys()].some((k) => !k.startsWith('park:'))) return Promise.resolve();
    return new Promise((resolve) => this.#idle.push(resolve));
  }

  /** Reads the notes changed since the last answer and schedules each one. */
  async poll(): Promise<void> {
    const listed = await (this.options.changes ?? ((since) => this.sync.remote.changed(since)))(this.#since);
    this.#since = listed.next;
    for (const [docId, row] of listed.docs) {
      const before = this.#seen.get(docId);
      this.#seen.set(docId, row);
      if (!before) continue;
      if ((row.leftAt ?? 0) > (before.leftAt ?? 0)) this.schedule(docId, 'leave');
      else if (row.updatedAt !== before.updatedAt || row.title !== before.title || (row.commentsAt ?? 0) !== (before.commentsAt ?? 0)) this.schedule(docId, 'change');
    }
  }

  /** The note a changed path in the folder belongs to: its file, or a picture in its assets folder. */
  #noteAt(name: string): NoteState | undefined {
    if (name.endsWith('.md')) return this.sync.noteOf(name);
    const parts = name.split(sep);
    if (parts.length < 3 || parts[parts.length - 2] !== ASSET_FOLDER) return undefined;
    const folder = parts.slice(0, -2).join(sep);
    for (const st of this.sync.notes.values()) if (!st.gone && dirname(st.rel) === folder) return st;
    return undefined;
  }

  /** Runs until the signal stops it. */
  async run(): Promise<void> {
    const signal = this.options.signal;
    const sleep = this.options.sleep ?? wait;
    // The first pass is tried until it goes through: a rate limit is waited out, another failure logged. Quick when
    // the folder was synced before: only what changed since is read.
    while (!signal?.aborted) {
      try {
        // Inside the one loop: timers that fire meanwhile only queue their notes.
        this.#busy = true;
        try {
          await this.pass(this.sync.notes.size > 0);
        } finally {
          this.#busy = false;
        }
        void this.#drain();
        break;
      } catch (error) {
        if (error instanceof Stop) throw error;
        if (error instanceof RateLimited) await sleep(error.retryAfterSec * 1000, signal);
        else {
          this.options.log?.('notes sync: ' + (error instanceof Error ? error.message : String(error)));
          break;
        }
      }
    }
    try {
      this.#watcher = watchFs(this.sync.root, { recursive: true }, (_event, name) => {
        if (!name) return;
        const st = this.#noteAt(String(name));
        if (st) this.schedule(st.docId, 'file');
      });
    } catch {
      // No file events here: the full pass every scanMs still finds file saves.
    }
    let lastScan = this.#now();
    try {
      while (!signal?.aborted) {
        try {
          if (this.stopped) throw this.stopped;
          await this.poll();
          if (this.#now() - lastScan >= (this.options.scanMs ?? FULL_PASS_MS)) {
            lastScan = this.#now();
            this.#enqueue(PASS);
          }
        } catch (error) {
          if (error instanceof Stop) throw error;
          if (error instanceof RateLimited) await sleep(error.retryAfterSec * 1000, signal);
          else this.options.log?.('notes sync: ' + (error instanceof Error ? error.message : String(error)));
        }
        const busy = this.#now() - this.#lastChange < BUSY_MS;
        await sleep(busy ? (this.options.pollMs ?? POLL_MS) : (this.options.idlePollMs ?? IDLE_POLL_MS), signal);
      }
    } finally {
      this.#watcher?.close();
      for (const t of this.#timers.values()) clearTimeout(t);
      this.#timers.clear();
      this.#queue = this.#queue.filter((x) => x !== PASS);
      await this.idle();
    }
  }
}

/** A timer, ended early by the signal; it leaves no listener behind either way. */
export function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

const FIRST_COPY = 'first-copy.json';
const FIRST_START = 'first-copy-start.json';

/** The first copy of the folder, once complete: when, how many notes and pictures, how long since the service first started, and how many items wait in the list. */
export interface FirstCopy {
  at: number;
  notes: number;
  pictures: number;
  tookMs: number;
  waiting: number;
}

/** When the service first started on this folder, kept across restarts; null once the first copy is complete. */
function firstCopyStart(stateDir: string, now: number): number | null {
  if (existsSync(join(stateDir, FIRST_COPY))) return null;
  const path = join(stateDir, FIRST_START);
  try {
    const at = (JSON.parse(readFileSync(path, 'utf8')) as { at?: unknown }).at;
    if (typeof at === 'number') return at;
  } catch {
    // Not started before.
  }
  writeFileSync(path, JSON.stringify({ at: now }) + '\n');
  return now;
}

/** The complete first copy recorded in stateDir, or null while it is not. */
export function readFirstCopy(stateDir: string): FirstCopy | null {
  try {
    return JSON.parse(readFileSync(join(stateDir, FIRST_COPY), 'utf8')) as FirstCopy;
  } catch {
    return null;
  }
}

const took = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? s + ' s' : Math.floor(s / 60) + ' min ' + (s % 60) + ' s';
};

export const firstCopyLine = (c: FirstCopy): string =>
  'first copy complete: ' + c.notes + ' notes, ' + c.pictures + ' pictures, took ' + took(c.tookMs) + (c.waiting ? '; ' + c.waiting + ' waiting in the list' : '');
