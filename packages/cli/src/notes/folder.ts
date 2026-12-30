// The notes folder and the sync's own state, which lives outside it. A moss note is a folder holding <Title>.md and
// a meta.json whose id the note keeps for good; the sync follows notes by that id, so a rename or a move re-attaches.
// One folder has one writer: a lock in its state dir. A folder the service owns is marked there too (folder.json),
// so the CLI's sync and watch refuse it, and the service refuses a sync workspace.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { CliError } from '../errors.ts';
import { STATE_DIR } from '../workspace.ts';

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
  const path = join(root, dirname(rel), 'meta.json');
  if (!isMossRel(rel) || !existsSync(path)) return null;
  try {
    const meta = JSON.parse(readFileSync(path, 'utf8')) as { id?: unknown };
    return typeof meta.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(meta.id) ? meta.id : null;
  } catch {
    return null;
  }
}

/** A note with no meta.json gets one in moss's shape, as moss writes when it first sees a note; answers its id. */
export function ensureId(root: string, rel: string): string | null {
  const path = join(root, dirname(rel), 'meta.json');
  if (!isMossRel(rel) || existsSync(path)) return metaId(root, rel);
  const id = randomUUID();
  const now = Math.floor(statSync(join(root, rel)).mtimeMs / 1000);
  writeFileSync(path, JSON.stringify({ id, title: basename(rel, '.md'), createdAt: now, updatedAt: now }, null, 2));
  return id;
}

export const readText = (root: string, rel: string): string => readFileSync(join(root, rel), 'utf8').replace(/\r\n?/g, '\n');
export const mtimeOf = (root: string, rel: string): number => statSync(join(root, rel)).mtimeMs;
export const hashOf = (text: string | Uint8Array): string => createHash('sha256').update(text).digest('hex');

/** Writes through a temporary file beside it, so a reader never sees half a note. */
export function replaceFile(path: string, bytes: string | Uint8Array): void {
  const tmp = join(dirname(path), '.' + basename(path) + '.notes-sync-tmp');
  writeFileSync(tmp, bytes);
  renameSync(tmp, path);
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

/** The folder the service owns that holds, or is inside, path; null when none does. */
export function notesOwner(env: Record<string, string | undefined>, path: string): string | null {
  const root = stateRoot(env);
  let dirs: string[];
  try {
    dirs = readdirSync(root);
  } catch {
    return null;
  }
  const at = real(path);
  for (const dir of dirs) {
    try {
      const owned = (JSON.parse(readFileSync(join(root, dir, 'folder.json'), 'utf8')) as { root?: unknown }).root;
      if (typeof owned === 'string' && (within(at, owned) || within(owned, at))) return owned;
    } catch {
      // Not a folder's state.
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
