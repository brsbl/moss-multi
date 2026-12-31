// The notes sync as a service: one folder, one writer, run until stopped. The server's changes arrive through its
// note listing, polled every second: a note is written one quiet second after its last change, or at once when the app
// says she left it. A file save is read half a second after the last write to it. Every pass also finds new, moved
// and deleted notes, reads her answers to what waits, and, for notes quiet for a while, compares file and server.
import { existsSync, lstatSync, readFileSync, watch as watchFs, type FSWatcher, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ASSET_DIR } from '@moss-multi/protocol/media';
import type { Api } from '../api.ts';
import { noteMedia } from '../media.ts';
import { mediaRefs } from '../workspace.ts';
import { CliError } from '../errors.ts';
import { RateLimited } from '../sync.ts';
import { noteComments } from './comments.ts';
import { type MediaTally, patientMedia, tallyLine } from './media-wait.ts';
import type { RemoteDoc } from './remote.ts';
import { type NoteHook, type NoteState, type NotesSync, Stop } from './service.ts';

export interface ServiceOptions {
  sync: NotesSync;
  /** For the media step; none is run without it. */
  client?: Api;
  signal?: AbortSignal;
  /** The wait after the last server change while she is still in the note. */
  debounceMs?: number;
  /** The wait after the last write to a file. */
  fileDebounceMs?: number;
  pollMs?: number;
  /** A full pass over the folder. */
  scanMs?: number;
  /** How long a note stays quiet before file and server are compared whole. */
  quietMs?: number;
  /** The server's listing; remote.docs() when absent. A row's leftAt is when the app last said she left the note. */
  changes?: () => Promise<Map<string, RemoteDoc & { leftAt?: number }>>;
  hook?: NoteHook;
  log?: (line: string) => void;
  /** The wait for the upload limit; a timer when absent. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export class NotesService {
  readonly sync: NotesSync;
  readonly options: ServiceOptions;
  #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #queue: string[] = [];
  #busy = false;
  #idle: (() => void)[] = [];
  #seen = new Map<string, { updatedAt: number; title: string; leftAt: number }>();
  #watcher: FSWatcher | null = null;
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
    this.#client = options.client && patientMedia(options.client, this.media, { signal: options.signal, sleep: options.sleep, onPassing: (name) => this.#passing.add(name) });
    const raw = options.client;
    if (raw) {
      this.sync.picturesFirst = async (st, added) => {
        const taken = new Set<string>();
        const once = patientMedia(raw, this.media, { signal: options.signal, patient: false, onUpload: (name) => taken.add(name) });
        const served = this.served(st);
        try {
          const step = await noteMedia({ root: this.sync.root, client: once, signal: options.signal, download: false, upload: true, sends: (name) => added.has(name) && !served.has(name) }, st.docId, st.rel);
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
    const served = new Set<string>();
    for (const k of st.known) if (k.from === 'server') for (const ref of mediaRefs(k.file)) served.add(ref.name);
    return served;
  }

  /** One note: body, then media, then the comments step. */
  async one(st: NoteState): Promise<void> {
    await this.sync.syncNote(st);
    await this.after(st);
  }

  /** The media step and the comments step, after the note's body. */
  async after(st: NoteState): Promise<void> {
    if (st.gone) return;
    const client = this.#client;
    if (client) {
      const served = this.served(st);
      // Before the first copy is complete, a picture she did not confirm stops the sync before it is sent.
      if (!this.sync.copied) {
        for (const ref of mediaRefs(this.sync.read(st.rel))) {
          const rel = join(dirname(st.rel), ASSET_DIR, ref.name);
          if (!served.has(ref.name) && existsSync(join(this.sync.root, rel))) this.sync.checkConfirmed(rel);
        }
      }
      this.#passing.clear();
      const step = await noteMedia({ root: this.sync.root, client, signal: this.options.signal, download: true, upload: true, sends: (name) => !served.has(name) }, st.docId, st.rel);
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
      st.mediaRetry = retry.length ? retry : undefined;
      st.mediaRefused = refused.length ? refused : undefined;
      this.sync.save(st);
      // The file now references the names the server gave, or lines waited for their pictures: they go up now.
      if (step.renames.size > 0 || st.heldPictures?.length) await this.sync.syncNote(st);
    }
    const hook = this.options.hook ?? noteComments;
    await hook({ root: this.sync.root, stateDir: this.sync.stateDir, writeNote: (rel, bytes, hash) => this.sync.writeNote(rel, bytes, hash) }, st.docId, st.rel);
  }

  /** A full pass: new, moved and gone notes, and each note that changed (every note on the first pass). */
  async pass(quick = false): Promise<void> {
    const start = firstCopyStart(this.sync.stateDir, this.media.startedAt);
    for (const st of await this.sync.round(quick)) await this.after(st);
    if (this.media.uploaded !== this.#logged) {
      this.#logged = this.media.uploaded;
      this.options.log?.(tallyLine(this.media));
    }
    if (start !== null) this.firstCopy(start);
  }

  /**
   * Once every note of the folder is on the server and every picture it uses is in (or listed, refused for another
   * reason): one line in the log, and the same in the state dir for notes status.
   */
  firstCopy(startedAt: number): FirstCopy | null {
    const files = this.sync.scan();
    // Complete once every note is on the server, or listed because it could not be; and no picture waits to be tried again.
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

  #enqueue(docId: string): void {
    if (!this.#queue.includes(docId)) this.#queue.push(docId);
    void this.#drain();
  }

  async #drain(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      while (this.#queue.length) {
        const st = this.sync.notes.get(this.#queue.shift()!);
        if (!st) continue;
        try {
          await this.one(st);
        } catch (error) {
          if (error instanceof Stop) {
            this.stopped = error;
            break;
          }
          if (error instanceof RateLimited) {
            this.#queue.unshift(st.docId);
            await sleep(error.retryAfterSec * 1000, this.options.signal);
            if (this.options.signal?.aborted) break;
            continue;
          }
          this.options.log?.('notes sync: ' + st.rel + ': ' + (error instanceof Error ? error.message : String(error)));
        }
      }
    } finally {
      this.#busy = false;
      if (!this.#queue.length && !this.#timers.size) for (const f of this.#idle.splice(0)) f();
    }
  }

  /** Resolves once nothing is queued, waiting or running. */
  idle(): Promise<void> {
    if (!this.#busy && !this.#queue.length && !this.#timers.size) return Promise.resolve();
    return new Promise((resolve) => this.#idle.push(resolve));
  }

  /** Reads the server's listing and schedules each note that changed there. */
  async poll(): Promise<void> {
    const rows = await (this.options.changes ?? (() => this.sync.remote.docs()))();
    for (const [docId, row] of rows) {
      const before = this.#seen.get(docId);
      const now = { updatedAt: row.updatedAt, title: row.title, leftAt: row.leftAt ?? 0 };
      this.#seen.set(docId, now);
      if (!before) continue;
      if (now.leftAt > before.leftAt) this.schedule(docId, 'leave');
      else if (now.updatedAt !== before.updatedAt || now.title !== before.title) this.schedule(docId, 'change');
    }
  }

  /** Notes quiet for quietMs get the whole comparison. */
  async quiet(now = Date.now()): Promise<void> {
    const quietMs = this.options.quietMs ?? 180_000;
    for (const st of [...this.sync.notes.values()]) {
      if (st.gone || this.#timers.has(st.docId) || this.#queue.includes(st.docId)) continue;
      if (now - Math.max(st.checkedAt, st.agreedMtime) < quietMs) continue;
      await this.sync.quietCheck(st);
    }
  }

  /** Runs until the signal stops it. */
  async run(): Promise<void> {
    const signal = this.options.signal;
    // The first pass is tried until it goes through: a rate limit is waited out, another failure logged.
    while (!signal?.aborted) {
      try {
        await this.pass();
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
        if (!name || !String(name).endsWith('.md')) return;
        const st = this.sync.noteOf(String(name));
        if (st) this.schedule(st.docId, 'file');
      });
    } catch {
      // No file events here: the full pass every scanMs still finds file saves.
    }
    let lastScan = Date.now();
    let lastQuiet = Date.now();
    try {
      while (!signal?.aborted) {
        try {
          if (this.stopped) throw this.stopped;
          await this.poll();
          if (Date.now() - lastScan >= (this.options.scanMs ?? 30_000)) {
            await this.idle();
            await this.pass(true);
            lastScan = Date.now();
          }
          if (Date.now() - lastQuiet >= 60_000) {
            await this.idle();
            await this.quiet();
            lastQuiet = Date.now();
          }
        } catch (error) {
          if (error instanceof Stop) throw error;
          if (error instanceof RateLimited) await sleep(error.retryAfterSec * 1000, signal);
          else this.options.log?.('notes sync: ' + (error instanceof Error ? error.message : String(error)));
        }
        await sleep(this.options.pollMs ?? 1000, signal);
      }
    } finally {
      this.#watcher?.close();
      for (const t of this.#timers.values()) clearTimeout(t);
      this.#timers.clear();
      await this.idle();
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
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
