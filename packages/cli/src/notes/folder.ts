// The notes folder and the sync's own state, which lives outside it. A moss note is a folder holding <Title>.md and
// a meta.json whose id the note keeps for good; the sync follows notes by that id, so a rename or a move re-attaches.
// One folder has one writer: a lock in its state dir. A folder the service owns is marked in the folder itself and in
// one register per user, whatever state dir it uses, so the CLI's sync and watch refuse it; the service refuses a sync
// workspace. Every read and write of a note stays inside the folder: a link is never followed, and a file replaced
// while the sync writes is kept and read again as a save.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { homedir, uptime } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { MARKDOWN_MAX_BYTES } from '@moss-multi/protocol/limits';
import { CliError } from '../errors.ts';
import { confined, readConfined, STATE_DIR, writeConfined } from '../workspace.ts';

/** Whether rel is a moss note: Name/Name.md. */
export const isMossRel = (rel: string): boolean => basename(dirname(rel)) === basename(rel, extname(rel)) && extname(rel) === '.md';

/**
 * Every .md under root, dot folders and the sync's own files aside, sorted; complete is false when a folder could not
 * be read, so a note missing from the list may only be out of sight for a moment.
 */
export function walkNotes(root: string): { rels: string[]; complete: boolean; asides: string[] } {
  const out: string[] = [];
  const asides: string[] = [];
  let complete = true;
  const go = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      complete = false;
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        if (entry.isFile() && ASIDE.test(entry.name)) asides.push(relative(root, join(dir, entry.name)));
        continue;
      }
      const path = join(dir, entry.name);
      if (entry.isDirectory()) go(path);
      else if (entry.isFile() && entry.name.endsWith('.md')) out.push(relative(root, path));
    }
  };
  go(root);
  return { rels: out.sort(), complete, asides };
}

/**
 * The swap's own files a scan found: a temporary file goes; an aside
 * whose note file is missing (its folder moved in the moment the place was empty, or a stop then) goes back in its
 * place. Answers the notes put back.
 */
export function settleAsides(root: string, asides: readonly string[], restore: (rel: string) => boolean, keep: (rel: string) => void): string[] {
  const back: string[] = [];
  for (const rel of asides) {
    const path = join(root, rel);
    // A write is never under way during a scan: a temporary file is one a stop left.
    if (rel.endsWith('.tmp')) {
      rmSync(path, { force: true });
      continue;
    }
    const name = basename(rel).slice(1).replace(/\.[0-9a-f]{12}\.aside$/, '');
    const target = join(dirname(path), name);
    if (lstatOf(target) || !restore(rel)) {
      // A write waits on it only while its place is empty; any other is kept with the versions.
      if (!restore(rel)) keep(rel);
      continue;
    }
    try {
      putBack(path, target);
      rmSync(path, { force: true });
      back.push(relative(root, target));
    } catch {
      // Taken meanwhile: that file is the note now, and the aside stays for the journal.
    }
  }
  return back;
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The note's id from its meta.json: null when there is none or it names none; 'unreadable' when it could not be read now. */
export function readId(root: string, rel: string): string | null | 'unreadable' {
  if (!isMossRel(rel)) return null;
  const metaRel = join(dirname(rel), 'meta.json');
  let bytes: Buffer;
  try {
    if (!lstatOf(join(root, confined(root, metaRel)))) return null;
    // A meta.json that is a link, or under one, is not read.
    bytes = readConfined(root, metaRel);
  } catch {
    return 'unreadable';
  }
  try {
    const meta = JSON.parse(bytes.toString('utf8')) as { id?: unknown };
    return typeof meta.id === 'string' && ID.test(meta.id) ? meta.id : null;
  } catch {
    // Moss writing it in place, for a moment.
    return 'unreadable';
  }
}

/** The note's id from its meta.json, or null. */
export function metaId(root: string, rel: string): string | null {
  const id = readId(root, rel);
  return id === 'unreadable' ? null : id;
}

/**
 * A note with no meta.json gets one in moss's shape, as moss writes when it first sees a note; answers its id.
 * created is told the meta.json it wrote, so undo can remove it. Written only where none is, never through a link.
 */
export function ensureId(root: string, rel: string, created?: (metaRel: string) => void): string | null {
  const metaRel = join(dirname(rel), 'meta.json');
  if (!isMossRel(rel) || lstatOf(join(root, metaRel))) return metaId(root, rel);
  const id = randomUUID();
  const now = Math.floor(statSync(join(root, confined(root, rel))).mtimeMs / 1000);
  writeConfined(root, metaRel, Buffer.from(JSON.stringify({ id, title: basename(rel, '.md'), createdAt: now, updatedAt: now }, null, 2)), null);
  created?.(metaRel);
  return id;
}

const lstatOf = (path: string) => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

/** A note's bytes as text, read inside the folder only: a link at or above it is refused. */
/** The most a note file may hold for the sync to read it; a larger one is never read, so never sent. */
export const NOTE_MAX_BYTES = MARKDOWN_MAX_BYTES;

/**
 * The one gate for what the sync reads from the folder to send: a regular file inside the folder, not a link and not
 * reached through one, of at most maxBytes, checked before and after the read. Throws a CliError when it is not.
 */
export function admitFile(root: string, rel: string, maxBytes: number): Buffer {
  const path = join(root, confined(root, rel));
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before?.isFile()) throw new CliError(1, 'no such file: ' + rel);
  if (before.size > maxBytes) throw new CliError(1, rel + ' is larger than ' + maxBytes + ' bytes, so it is not read', 413);
  // A second name for the file may be outside the folder: such a file is not read, so never sent.
  if (before.nlink > 1) throw new CliError(1, rel + ' has another name (a hard link), perhaps outside the folder, so it is not read');
  const bytes = readConfined(root, rel);
  if (bytes.byteLength > maxBytes) throw new CliError(1, rel + ' is larger than ' + maxBytes + ' bytes, so it is not read', 413);
  return bytes;
}

export const readRaw = (root: string, rel: string): string => admitFile(root, rel, NOTE_MAX_BYTES).toString('utf8');
export const readText = (root: string, rel: string): string => readRaw(root, rel).replace(/\r\n?/g, '\n');
export const mtimeOf = (root: string, rel: string): number => statSync(join(root, confined(root, rel))).mtimeMs;
const norm = (text: string) => text.replace(/\r\n?/g, '\n');
export const hashOf = (text: string | Uint8Array): string => createHash('sha256').update(text).digest('hex');
/** Line endings as the file had them: a file with CRLF keeps CRLF. */
export const withEndings = (text: string, like: string): string => (like.includes('\r\n') ? text.replace(/\r?\n/g, '\r\n') : text);

/** One step of a swap, where a test may save the file or stop the process. */
export type SwapStep = 'temp-written' | 'aside' | 'linked';

/**
 * What a swap found. written: ours stands, and aside holds what stood there. changed: the file was not the expected
 * one, and nothing was written. raced: a file appeared in the moment the place was empty; it stands, ours was not
 * placed, and aside holds what stood there before. displaced: the aside when it is not what was read, a save that
 * came in between.
 */
export interface Swapped {
  result: 'written' | 'changed' | 'raced';
  aside?: string;
  displaced?: string;
}

/** The aside a swap leaves beside the note: dot-named, so neither moss nor a scan reads it as a note. */
export const asideOf = (target: string, tag: string): string => join(dirname(target), '.' + basename(target) + '.' + tag + '.aside');
const ASIDE = /^\..+\.[0-9a-f]{12}\.(aside|tmp)$/;

/** For tests: called before each write of writeNew, to make the disk run out there. */
export const writeFaults: { before?: (path: string, at: number) => void } = {};

/** Writes all of bytes to a new file at path, flushed to disk when durable; a short or failed write leaves no file. */
export function writeNew(path: string, bytes: string | Uint8Array, durable = true): void {
  const data = typeof bytes === 'string' ? Buffer.from(bytes) : bytes;
  const fd = openSync(path, 'wx');
  try {
    for (let at = 0; at < data.byteLength;) {
      writeFaults.before?.(path, at);
      at += writeSync(fd, data, at, Math.min(data.byteLength - at, 1 << 20));
    }
    if (durable) fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(path, { force: true });
    throw error;
  }
  closeSync(fd);
}

/**
 * Replaces the file rel with next when it holds expected (line endings aside). The new file is written and flushed
 * first; the file there is renamed aside, which takes whatever stands there now; the new one is linked into place,
 * which never replaces a file that appeared in the moment the place was empty. A reader sees the old file, the new one,
 * or for a moment none, never half of one. journal is told the aside before the rename, so a stop in the gap is put
 * right at the next start. The aside stays for the caller: a program still writing to the old file writes into it.
 */
export function swapFile(root: string, rel: string, next: string, expected: string, journal: (aside: string) => void, step?: (at: SwapStep) => void, owns?: () => boolean): Swapped {
  const target = join(root, confined(root, rel));
  let raw: string;
  try {
    raw = readRaw(root, rel);
  } catch {
    return { result: 'changed' };
  }
  if (norm(raw) !== expected) return { result: 'changed' };
  const tag = randomBytes(6).toString('hex');
  const temp = join(dirname(target), '.' + basename(target) + '.' + tag + '.tmp');
  const aside = asideOf(target, tag);
  writeNew(temp, withEndings(next, raw));
  try {
    step?.('temp-written');
    journal(aside);
    confined(root, rel);
    if (owns && !owns()) return { result: 'changed' };
    try {
      renameSync(target, aside);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { result: 'changed' };
      throw error;
    }
    step?.('aside');
    // The folder holds another note now (its file and meta.json replaced): its file goes back, and nothing is placed.
    if (owns && !owns()) {
      try {
        putBack(aside, target);
        rmSync(aside, { force: true });
      } catch {
        // Taken meanwhile: the aside stays, kept by the next scan with the versions of the note the folder holds.
      }
      return { result: 'changed' };
    }
    try {
      linkSync(temp, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return { result: 'raced', aside, ...displacedOf(aside, expected) };
      // A volume without hard links: an exclusive copy, which also never replaces a file that appeared.
      try {
        copyFileSync(temp, target, constants.COPYFILE_EXCL);
      } catch (copyError) {
        if ((copyError as NodeJS.ErrnoException).code === 'EEXIST') return { result: 'raced', aside, ...displacedOf(aside, expected) };
        throw copyError;
      }
    }
    step?.('linked');
  } finally {
    rmSync(temp, { force: true });
  }
  return { result: 'written', aside, ...displacedOf(aside, expected) };
}

/**
 * Puts a file set aside back at target, never over a file that appeared meanwhile: by a link when the aside has no
 * other name, else (a kept version shares it, or the volume has no links) by an exclusive copy, so the note never has a
 * second name the read gate refuses.
 */
export function putBack(aside: string, target: string): void {
  if ((lstatOf(aside)?.nlink ?? 1) <= 1) {
    try {
      linkSync(aside, target);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
    }
  }
  copyFileSync(aside, target, constants.COPYFILE_EXCL);
}

/** The aside's text when it is not what was expected: a save between the read and the swap. */
export function displacedOf(aside: string, expected: string): { displaced?: string } {
  const text = asideText(aside);
  return text !== null && norm(text) !== expected ? { displaced: text } : {};
}

export function asideText(aside: string): string | null {
  try {
    return lstatSync(aside).isFile() ? readFileSync(aside, 'utf8') : null;
  } catch {
    return null;
  }
}

/** Temporary files a stop left beside the given notes: removed at the start. Asides are the journal's. */
export function cleanTemps(root: string, rels: readonly string[]): number {
  let n = 0;
  for (const dir of new Set(rels.map((rel) => join(root, dirname(rel))))) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (ASIDE.test(name) && name.endsWith('.tmp')) {
        rmSync(join(dir, name), { force: true });
        n++;
      }
    }
  }
  return n;
}

/** Where the service keeps state for its folders: MOSS_MULTI_NOTES_STATE, else the platform's own place. */
export function stateRoot(env: Record<string, string | undefined>): string {
  if (env.MOSS_MULTI_NOTES_STATE) return resolve(env.MOSS_MULTI_NOTES_STATE);
  const home = env.HOME || homedir();
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'moss-multi', 'notes');
  return join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'moss-multi', 'notes');
}

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};
const within = (inner: string, outer: string) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);

/** The state dir for a folder: one per folder, named by its real path. */
export const stateDirFor = (env: Record<string, string | undefined>, folder: string): string =>
  join(stateRoot(env), hashOf(real(folder)).slice(0, 16));

/** The mark in a folder the notes sync owns. */
export const MARKER = '.moss-multi-notes';

/** The one register of owned folders, per user: the platform's own place, whatever state dir a folder uses. */
export function registerDir(env: Record<string, string | undefined>): string {
  const home = env.HOME || homedir();
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'moss-multi', 'notes-folders');
  return join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'moss-multi', 'notes-folders');
}

const registerFile = (env: Record<string, string | undefined>, root: string) => join(registerDir(env), hashOf(real(root)).slice(0, 16) + '.json');

export interface Registered {
  root: string;
  stateDir: string;
  /** The notes this sync made on the server, or re-attached to: the only ones a meta.json id may tie a file to. */
  ids: string[];
  /** The meta.json files it wrote, for undo. */
  metas: string[];
}

export function readRegistered(env: Record<string, string | undefined>, root: string): Registered | null {
  try {
    return JSON.parse(readFileSync(registerFile(env, root), 'utf8')) as Registered;
  } catch {
    return null;
  }
}

/** Marks root as owned: in the register and in the folder itself. */
export function registerFolder(env: Record<string, string | undefined>, root: string, stateDir: string): Registered {
  const had = readRegistered(env, root);
  const entry: Registered = { root: real(root), stateDir, ids: had?.ids ?? [], metas: had?.metas ?? [] };
  mkdirSync(registerDir(env), { recursive: true });
  writeFileSync(registerFile(env, root), JSON.stringify(entry, null, 2));
  if (!lstatOf(join(root, MARKER))) writeConfined(root, MARKER, Buffer.from(JSON.stringify({ owner: 'moss-multi notes', stateDir }, null, 2) + '\n'), null);
  return entry;
}

export function updateRegistered(env: Record<string, string | undefined>, root: string, change: (entry: Registered) => void): void {
  const entry = readRegistered(env, root);
  if (!entry) return;
  change(entry);
  writeFileSync(registerFile(env, root), JSON.stringify(entry, null, 2));
}

/** Clears the mark and the register entry. */
export function unregisterFolder(env: Record<string, string | undefined>, root: string): void {
  rmSync(registerFile(env, root), { force: true });
  const marker = join(root, MARKER);
  if (lstatOf(marker)?.isFile()) rmSync(marker, { force: true });
}

/** The folder the service owns that holds, or is inside, path; null when none does. */
export function notesOwner(env: Record<string, string | undefined>, path: string): string | null {
  const at = real(path);
  for (let dir = at; ; dir = dirname(dir)) {
    if (lstatOf(join(dir, MARKER))?.isFile()) return dir;
    if (dirname(dir) === dir) break;
  }
  const places: { dir: string; read: (name: string) => unknown }[] = [
    { dir: registerDir(env), read: (name) => (JSON.parse(readFileSync(join(registerDir(env), name), 'utf8')) as { root?: unknown }).root },
    { dir: stateRoot(env), read: (name) => (JSON.parse(readFileSync(join(stateRoot(env), name, 'folder.json'), 'utf8')) as { root?: unknown }).root },
  ];
  for (const place of places) {
    let names: string[];
    try {
      names = readdirSync(place.dir);
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const owned = place.read(name);
        if (typeof owned === 'string' && (within(at, owned) || within(owned, at))) return owned;
      } catch {
        // Not a folder's entry.
      }
    }
  }
  return null;
}

/** Refuses a folder the service must not own: a sync workspace at, above or inside it, or one holding its state. */
export function checkFolder(folder: string, stateDir: string): string {
  const root = real(folder);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) throw new CliError(1, folder + ' is not a folder');
  if (within(real(stateDir), root)) throw new CliError(1, 'the sync keeps its state outside the notes folder; choose a state folder elsewhere');
  for (let dir = root; ; dir = dirname(dir)) {
    if (existsSync(join(dir, STATE_DIR))) throw new CliError(1, dir + ' is a sync workspace; the notes sync does not run on a folder that sync or watch use');
    if (dirname(dir) === dir) break;
  }
  const nested = (dir: string): string | null => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === STATE_DIR) return dir;
      if (entry.name.startsWith('.')) continue;
      const found = nested(join(dir, entry.name));
      if (found) return found;
    }
    return null;
  };
  const inside = nested(root);
  if (inside) throw new CliError(1, inside + ' is a sync workspace inside the folder; the notes sync does not run on a folder that sync or watch use');
  return root;
}

export interface FolderLock {
  /** Whether the lock is still this process's: checked each pass, so a writer whose lock was taken stops. */
  held(): boolean;
  release(): void;
}

/** This boot of the machine: the kernel's boot id, or the boot time to the minute where there is none. */
export function bootId(): string {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return 'up-' + Math.round((Date.now() - uptime() * 1000) / 60_000);
  }
}

/**
 * The one writer for a folder: a lock file in its state dir naming this process and this boot. A lock left by a
 * process that is gone, or by an earlier boot, is broken: renamed away under a name of its own, and put back when what
 * was renamed is not the lock that was read, so two processes breaking it at once never both hold it.
 */
export function lockFolder(stateDir: string, root: string): FolderLock {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'lock');
  const body = JSON.stringify({ pid: process.pid, boot: bootId(), at: Date.now(), tag: randomBytes(6).toString('hex') });
  const read = (p: string) => {
    try {
      return readFileSync(p, 'utf8');
    } catch {
      return null;
    }
  };
  for (let i = 0; i < 3; i++) {
    try {
      writeNew(path, body);
      writeFileSync(join(stateDir, 'folder.json'), JSON.stringify({ root }, null, 2));
      return { held: () => read(path) === body, release: () => void (read(path) === body && rmSync(path, { force: true })) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const raw = read(path);
    if (raw === null) continue;
    let held: { pid?: unknown; boot?: unknown } = {};
    try {
      held = JSON.parse(raw) as typeof held;
    } catch {
      // Half written by a process stopped at that moment: no process to wait for.
    }
    const stale = typeof held.pid !== 'number' || held.boot !== bootId() || !alive(held.pid);
    if (!stale) throw new CliError(1, 'another notes sync (pid ' + String(held.pid) + ') is running on ' + root);
    const moved = path + '.' + randomBytes(6).toString('hex');
    try {
      renameSync(path, moved);
    } catch {
      continue;
    }
    if (read(moved) !== raw) {
      // Another process took the lock meanwhile: it is put back, and it stands.
      try {
        linkSync(moved, path);
      } catch {
        // Taken again already.
      }
      rmSync(moved, { force: true });
      throw new CliError(1, 'another notes sync is running on ' + root);
    }
    rmSync(moved, { force: true });
  }
  throw new CliError(1, 'could not take the lock for ' + root);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** How long an earlier version is kept. */
export const KEEP_VERSIONS_MS = 30 * 24 * 60 * 60_000;

/** The earlier versions of a note's file, kept in the state dir for 30 days. */
export class Versions {
  readonly #last = new Map<string, number>();

  constructor(private readonly dir: string) {}

  #dir(key: string) {
    return join(this.dir, 'versions', key.replace(/[^\w-]/g, '_'));
  }

  list(key: string): number[] {
    try {
      return readdirSync(this.#dir(key)).map((name) => Number(name.replace(/\.md$/, ''))).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
    } catch {
      return [];
    }
  }

  read(key: string, n: number): string | null {
    try {
      return readFileSync(join(this.#dir(key), String(n) + '.md'), 'utf8');
    } catch {
      return null;
    }
  }

  #next(key: string): { n: number; path: string } {
    let last = this.#last.get(key);
    if (last === undefined) last = this.list(key).at(-1) ?? 0;
    mkdirSync(this.#dir(key), { recursive: true });
    this.#last.set(key, last + 1);
    return { n: last + 1, path: join(this.#dir(key), String(last + 1) + '.md') };
  }

  /**
   * Moves a swap's aside into the versions: a rename, so a program still writing to the old file goes on writing into
   * the kept one; across volumes a copy, kept only once it reads back the same. Answers the kept path, or null when the
   * copy did not read back the same (the aside then stays where it is).
   */
  keep(key: string, aside: string): string | null {
    const { path } = this.#next(key);
    try {
      renameSync(aside, path);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      const bytes = readFileSync(aside);
      writeNew(path, bytes);
      if (!readFileSync(path).equals(bytes)) return null;
      rmSync(aside, { force: true });
      return path;
    }
  }

  /**
   * Keeps the file at path as the next version by a hard link, so a program still writing to it after it was replaced
   * writes into the kept copy too; a copy where a link cannot be made. Answers the kept path.
   */
  link(key: string, path: string): string {
    const next = this.#next(key);
    try {
      linkSync(path, next.path);
    } catch {
      writeNew(next.path, readFileSync(path), false);
    }
    return next.path;
  }

  /** Keeps text as the next version, unless it is the latest already; answers its number. */
  save(key: string, text: string): number {
    const last = this.#last.get(key) ?? this.list(key).at(-1);
    if (last !== undefined && this.read(key, last) === text) return last;
    const { n, path } = this.#next(key);
    writeNew(path, text, false);
    return n;
  }

  /** Removes versions older than KEEP_VERSIONS_MS; answers how many. */
  prune(now: number): number {
    let n = 0;
    let keys: string[];
    try {
      keys = readdirSync(join(this.dir, 'versions'));
    } catch {
      return 0;
    }
    for (const key of keys) {
      for (const v of this.list(key)) {
        const path = join(this.#dir(key), String(v) + '.md');
        try {
          // Its change time: when it was kept (a link or a rename sets it), not when the file was last written.
          if (statSync(path).ctimeMs < now - KEEP_VERSIONS_MS) {
            rmSync(path, { force: true });
            n++;
          }
        } catch {
          // Gone already.
        }
      }
    }
    return n;
  }
}
