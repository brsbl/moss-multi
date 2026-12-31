// The notes folder and the sync's own state, which lives outside it. A moss note is a folder holding <Title>.md and
// a meta.json whose id the note keeps for good; the sync follows notes by that id, so a rename or a move re-attaches.
// One folder has one writer: a lock in its state dir. A folder the service owns is marked in the folder itself and in
// one register per user, whatever state dir it uses, so the CLI's sync and watch refuse it; the service refuses a sync
// workspace. Every read and write of a note stays inside the folder: a link is never followed, and a file replaced
// while the sync writes is kept and read again as a save.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { MARKDOWN_MAX_BYTES } from '@moss-multi/protocol/limits';
import { CliError } from '../errors.ts';
import { confined, readConfined, STATE_DIR, writeConfined } from '../workspace.ts';

/** Whether rel is a moss note: Name/Name.md. */
export const isMossRel = (rel: string): boolean => basename(dirname(rel)) === basename(rel, extname(rel)) && extname(rel) === '.md';

/** Every .md under root, dot folders and the sync's own files aside, sorted. */
export function walkNotes(root: string): string[] {
  const out: string[] = [];
  const go = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) go(path);
      else if (entry.isFile() && entry.name.endsWith('.md')) out.push(relative(root, path));
    }
  };
  go(root);
  return out.sort();
}

/** The note's id from its meta.json, or null. */
export function metaId(root: string, rel: string): string | null {
  if (!isMossRel(rel)) return null;
  try {
    // A meta.json that is a link, or under one, is not read.
    const meta = JSON.parse(readConfined(root, join(dirname(rel), 'meta.json')).toString('utf8')) as { id?: unknown };
    return typeof meta.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(meta.id) ? meta.id : null;
  } catch {
    return null;
  }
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
  const bytes = readConfined(root, rel);
  if (bytes.byteLength > maxBytes) throw new CliError(1, rel + ' is larger than ' + maxBytes + ' bytes, so it is not read', 413);
  return bytes;
}

export const readRaw = (root: string, rel: string): string => admitFile(root, rel, NOTE_MAX_BYTES).toString('utf8');
export const readText = (root: string, rel: string): string => readRaw(root, rel).replace(/\r\n?/g, '\n');
export const mtimeOf = (root: string, rel: string): number => statSync(join(root, confined(root, rel))).mtimeMs;
export const hashOf = (text: string | Uint8Array): string => createHash('sha256').update(text).digest('hex');
/** Line endings as the file had them: a file with CRLF keeps CRLF. */
export const withEndings = (text: string, like: string): string => (like.includes('\r\n') ? text.replace(/\r?\n/g, '\r\n') : text);

/** What a write found: whether its bytes stand, and the file it displaced when that was not the one expected. */
export interface Swapped {
  written: boolean;
  /** The file that stood there instead of the expected one (an agent's save in between), kept so no word is lost. */
  displaced: string | null;
}

/**
 * Replaces the note file rel with bytes when it still holds expected (compared with line endings aside), so a reader
 * never sees half a note and a save in between is never lost: the file that stands there is moved aside in the same
 * step the new one could take its place, and when it is not the expected one it is put back (or, if another save took
 * the place meanwhile, answered as displaced). Never follows a link; the temporary file has a fresh name.
 * between: called after the new file is made and before the swap (tests put a save there).
 */
export function swapFile(root: string, rel: string, bytes: string, expected: string, between?: () => void): Swapped {
  const safe = confined(root, rel);
  const target = join(root, safe);
  const tag = randomBytes(6).toString('hex');
  const temp = join(dirname(target), '.' + basename(target) + '.' + tag + '.tmp');
  const aside = join(dirname(target), '.' + basename(target) + '.' + tag + '.was');
  const fd = openSync(temp, 'wx');
  let ino: number;
  try {
    writeSync(fd, bytes);
    ino = fstatSync(fd).ino;
  } finally {
    closeSync(fd);
  }
  try {
    between?.();
    confined(root, safe);
    renameSync(target, aside);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  let placed = true;
  try {
    // A link, unlike a rename, never replaces a file that appeared in the moment the place was empty.
    linkSync(temp, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') placed = false;
    else if (!lstatOf(target)) renameSync(temp, target);
    else placed = false;
  }
  rmSync(temp, { force: true });
  const was = lstatOf(aside);
  const before = was?.isFile() ? readFileSync(aside, 'utf8') : null;
  const same = before !== null && before.replace(/\r\n?/g, '\n') === expected;
  if (placed && same) {
    rmSync(aside, { force: true });
    return { written: true, displaced: null };
  }
  if (placed && was?.isFile() && lstatOf(target)?.ino === ino) {
    // Ours stands over a save that came in between: that save is put back, and read as a save.
    renameSync(aside, target);
    return { written: false, displaced: before };
  }
  rmSync(aside, { force: true });
  return { written: false, displaced: same ? null : before };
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
  release(): void;
}

/** The one writer for a folder: a lock file in its state dir, broken only when its process on this machine is gone. */
export function lockFolder(stateDir: string, root: string): FolderLock {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'lock');
  const body = JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() });
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(path, body, { flag: 'wx' });
      writeFileSync(join(stateDir, 'folder.json'), JSON.stringify({ root }, null, 2));
      return { release: () => (readFileSync(path, 'utf8') === body ? rmSync(path, { force: true }) : undefined) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    let held: { pid?: number; host?: string } = {};
    try {
      held = JSON.parse(readFileSync(path, 'utf8')) as typeof held;
    } catch {
      // Unreadable: treated as held.
    }
    if (held.host === hostname() && typeof held.pid === 'number' && !alive(held.pid)) {
      rmSync(path, { force: true });
      continue;
    }
    throw new CliError(1, 'another notes sync' + (held.pid ? ' (pid ' + held.pid + ')' : '') + ' is running on ' + root);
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

/** The earlier versions of a note's file, kept in the state dir before every write. */
export class Versions {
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

  /**
   * Keeps the file at path as the next version by a hard link, so a program still writing to it after it is replaced
   * writes into the kept copy, where the sync finds it; a copy where a link cannot be made. Answers the kept path.
   */
  link(key: string, path: string): string {
    const all = this.list(key);
    const n = (all[all.length - 1] ?? 0) + 1;
    mkdirSync(this.#dir(key), { recursive: true });
    const kept = join(this.#dir(key), String(n) + '.md');
    try {
      linkSync(path, kept);
    } catch {
      writeFileSync(kept, readFileSync(path));
    }
    return kept;
  }

  /** Keeps text as the next version, unless it is the latest already; answers its number. */
  save(key: string, text: string): number {
    const all = this.list(key);
    const last = all[all.length - 1];
    if (last !== undefined && this.read(key, last) === text) return last;
    const n = (last ?? 0) + 1;
    mkdirSync(this.#dir(key), { recursive: true });
    writeFileSync(join(this.#dir(key), String(n) + '.md'), text);
    return n;
  }
}
