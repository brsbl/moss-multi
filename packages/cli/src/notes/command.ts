// moss-multi notes: the notes sync for one folder of moss notes (service.ts), from a terminal or as a login service.
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ASSET_DIR } from '@moss-multi/protocol/media';
import type { Api, ApiOptions } from '../api.ts';
import { CliError } from '../errors.ts';
import { mediaRefs } from '../workspace.ts';
import { checkFolder, hashOf, isMossRel, lockFolder, readRaw, readRegistered, registerFolder, stateDirFor, unregisterFolder, updateRegistered, walkNotes } from './folder.ts';
import { restRemote } from './remote.ts';
import { type KnownIds, NotesSync, Stop } from './service.ts';
import { firstCopyLine, NotesService, readFirstCopy } from './service-loop.ts';

export const NOTES_USAGE = [
  '  notes dry-run <folder>                       lists every note and picture the first copy would send, with sizes,',
  '                                               and the list\'s code to confirm it with',
  '  notes confirm <folder> <code>                confirms that list: the first copy sends only what is in it',
  '  notes undo <folder>                          the folder is no longer the notes sync\'s: says where the saved',
  '                                               versions are and how to revoke the sync\'s key',
  '  notes sync <folder> [--json]                 one pass of the notes sync over a folder of moss notes: each note',
  '                                               keeps its meta.json id on the server, and saves go both ways; a note',
  '                                               the sync is unsure of stops and is listed (notes status)',
  '  notes watch <folder>                         the notes sync as a service, until stopped; one folder, one writer',
  '  notes status <folder> [--json]               whether the first copy is complete, and the notes that wait for you',
  '  notes versions <folder> <note.md>            the earlier versions the sync kept of a note file, as plain files',
  '                                               The sync keeps its state and earlier versions outside the folder,',
  '                                               in one place per folder; sync and watch refuse it',
  '',
].join('\n');

export interface NotesDeps {
  env: Record<string, string | undefined>;
  cwd: () => string;
  api: (signal?: AbortSignal, more?: Pick<ApiOptions, 'uploadRetries'>) => Api;
  line: (text: string) => void;
  stderr: (text: string) => void;
  json: (data: unknown) => void;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}

function flags(args: string[], values: string[], booleans: string[]) {
  const positionals: string[] = [];
  const out = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (booleans.includes(name)) out.set(name, true);
    else if (values.includes(name)) {
      const value = args[++i];
      if (value === undefined) throw new CliError(1, '--' + name + ' needs a value');
      out.set(name, value);
    } else throw new CliError(1, 'unknown option --' + name);
  }
  return { positionals, flags: out };
}

export async function notesCommand(args: string[], deps: NotesDeps): Promise<number> {
  const [sub, ...rest] = args;
  const parsed = flags(rest, [], ['json']);
  const [folderArg, noteArg] = parsed.positionals;
  if (!sub || !folderArg) throw new CliError(1, 'usage:\n' + NOTES_USAGE);
  const folder = resolve(deps.cwd(), folderArg);
  // One state folder per folder, never chosen by a flag.
  const stateDir = stateDirFor(deps.env, folder);
  const root = checkFolder(folder, stateDir);
  const known = registerIds(deps.env, root, stateDir);
  const open = (client: Api, confirmed: Map<string, string> | null = null) => new NotesSync({ root, stateDir, remote: restRemote(client), known, confirmed });

  if (sub === 'dry-run') {
    const plan = planOf(root);
    for (const e of plan.entries) deps.line(e.kind.padEnd(8) + String(e.bytes).padStart(10) + '  ' + e.rel);
    deps.line(plan.notes + ' notes and ' + plan.pictures + ' pictures, ' + plan.bytes + ' bytes in all, would go up.');
    deps.line('To confirm this list: moss-multi notes confirm ' + folderArg + ' ' + plan.code);
    return 0;
  }
  if (sub === 'confirm') {
    const plan = planOf(root);
    if (!noteArg || noteArg !== plan.code) throw new CliError(1, 'the folder no longer matches that list; run moss-multi notes dry-run again and confirm the new code');
    writeFileSync(join(ensured(stateDir), CONFIRMED), JSON.stringify({ root, code: plan.code, entries: plan.entries.map((e) => [e.rel, e.hash]), at: Date.now() }));
    deps.line('confirmed: the first copy sends these ' + plan.notes + ' notes and ' + plan.pictures + ' pictures, and stops if anything else appears before it is complete');
    return 0;
  }
  if (sub === 'undo') return undo(deps, root, stateDir);

  if (sub === 'status') {
    const sync = open(deps.api());
    const waiting = sync.waiting();
    const firstCopy = readFirstCopy(stateDir);
    if (parsed.flags.has('json')) {
      deps.json({ firstCopy, waiting });
      return 0;
    }
    deps.line(firstCopy ? firstCopyLine(firstCopy) + ' (' + new Date(firstCopy.at).toISOString() + ')' : 'first copy not complete yet');
    if (!waiting.length) deps.line('nothing waits');
    else for (const w of waiting) deps.line(w.rel + ': ' + w.what + ': ' + w.why + (w.comment ? ' (a comment in the app)' : ''));
    return 0;
  }
  if (sub === 'versions') {
    if (!noteArg) throw new CliError(1, 'usage: moss-multi notes versions <folder> <note.md>');
    const rel = relative(root, isAbsolute(noteArg) ? noteArg : resolve(deps.cwd(), noteArg));
    const sync = open(deps.api());
    const st = sync.noteOf(rel) ?? sync.noteOf(noteArg);
    if (!st) throw new CliError(1, noteArg + ' is not a note this sync follows');
    const all = sync.versions.list(st.docId);
    if (!all.length) deps.line('no earlier versions');
    for (const n of all) deps.line(String(n) + '  ' + join(stateDir, 'versions', st.docId, n + '.md'));
    deps.line('to put one back, copy it over the note file: the sync reads that as a save');
    return 0;
  }
  if (sub !== 'sync' && sub !== 'watch') throw new CliError(1, 'unknown notes command "' + sub + '"');

  let signal = deps.signal;
  let unhook = () => {};
  if (sub === 'watch' && !signal) {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    unhook = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    };
    signal = controller.signal;
  }
  // The first copy sends only the list she confirmed for this folder.
  let confirmed: Map<string, string> | null = null;
  if (!readFirstCopy(stateDir)) {
    confirmed = readConfirmed(stateDir, root);
    if (!confirmed) throw new CliError(1, 'nothing is sent before you confirm what the first copy sends: run moss-multi notes dry-run ' + folderArg + ', then moss-multi notes confirm ' + folderArg + ' <code>');
    const extra = planOf(root).entries.map((e) => e.rel).filter((rel) => !confirmed!.has(rel));
    if (extra.length) throw new CliError(1, 'the folder holds what you did not confirm, so nothing was sent: ' + extra.slice(0, 10).join(', ') + (extra.length > 10 ? ' and ' + (extra.length - 10) + ' more' : '') + '. Run moss-multi notes dry-run again and confirm the new list');
  }
  // State lost after notes were copied up: the sync does not start, so nothing is tied by guesswork.
  if ((readRegistered(deps.env, root)?.ids.length ?? 0) > 0 && !readdirSafe(join(stateDir, 'notes')).some((n) => n.endsWith('.json'))) {
    throw new CliError(1, 'the notes sync\'s state for this folder is gone, so it does not start. Its notes are already in the app; run moss-multi notes undo ' + folderArg + ' and set the folder up again');
  }
  const lock = lockFolder(stateDir, root);
  registerFolder(deps.env, root, stateDir);
  try {
    // The service waits out the upload limit itself, counting each wait for her log.
    const client = deps.api(signal, { uploadRetries: 0 });
    const sync = open(client, confirmed);
    const service = new NotesService({ sync, client, signal, lock, log: deps.stderr });
    if (sub === 'sync') {
      await service.pass();
      for (const n of sync.notices) deps.stderr(n.rel + ': ' + n.message);
      const waiting = sync.waiting();
      if (parsed.flags.has('json')) deps.json({ notices: sync.notices, waiting });
      else deps.line(sync.notes.size + ' notes; ' + sync.writes + ' file(s) written; ' + waiting.length + ' waiting for you');
      return 0;
    }
    deps.line('notes sync watching ' + root);
    await service.run();
    return 0;
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    deps.stderr('notes sync stopped: ' + error.message);
    // As a service, a stop that needs her is not restarted.
    return sub === 'watch' ? 0 : 1;
  } finally {
    lock.release();
    unhook();
  }
}

const CONFIRMED = 'confirmed.json';

const ensured = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  return dir;
};

interface PlanEntry {
  kind: 'note' | 'picture';
  rel: string;
  bytes: number;
  hash: string;
}

/** Every note and picture the first copy would send, sorted, with sizes and hashes; its code is a hash of the list. Writes nothing. */
export function planOf(root: string): { entries: PlanEntry[]; notes: number; pictures: number; bytes: number; code: string } {
  const entries: PlanEntry[] = [];
  const seen = new Set<string>();
  for (const rel of walkNotes(root).rels) {
    if (!isMossRel(rel)) continue;
    let raw: string;
    try {
      raw = readRaw(root, rel);
    } catch {
      continue;
    }
    const text = raw.replace(/\r\n?/g, '\n');
    entries.push({ kind: 'note', rel, bytes: Buffer.byteLength(raw), hash: hashOf(raw) });
    for (const ref of mediaRefs(text)) {
      const pic = join(dirname(rel), ASSET_DIR, ref.name);
      if (seen.has(pic)) continue;
      seen.add(pic);
      try {
        const s = lstatSync(join(root, pic));
        if (s.isFile()) entries.push({ kind: 'picture', rel: pic, bytes: s.size, hash: hashOf(readFileSync(join(root, pic))) });
      } catch {
        // Named but not here: nothing to send.
      }
    }
  }
  entries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const code = hashOf(root + '\n' + entries.map((e) => e.kind + '\t' + e.bytes + '\t' + e.hash + '\t' + e.rel).join('\n')).slice(0, 12);
  return { entries, notes: entries.filter((e) => e.kind === 'note').length, pictures: entries.filter((e) => e.kind === 'picture').length, bytes: entries.reduce((n, e) => n + e.bytes, 0), code };
}

/** The list confirmed for this exact folder, by path with each one's hash, or null. */
export function readConfirmed(stateDir: string, root: string): Map<string, string> | null {
  try {
    const c = JSON.parse(readFileSync(join(stateDir, CONFIRMED), 'utf8')) as { root?: unknown; entries?: unknown };
    if (c.root !== root || !Array.isArray(c.entries)) return null;
    return new Map((c.entries as unknown[]).map((e) => (Array.isArray(e) ? [String(e[0]), String(e[1])] : [String(e), ''])));
  } catch {
    return null;
  }
}

/** The ids a meta.json may tie a file to, kept in the one register of owned folders, so lost state keeps them. */
function registerIds(env: Record<string, string | undefined>, root: string, stateDir: string): KnownIds {
  const ids = new Set(readRegistered(env, root)?.ids ?? []);
  const ensure = () => readRegistered(env, root) ?? registerFolder(env, root, stateDir);
  return {
    has: (id) => ids.has(id),
    add: (id) => {
      if (ids.has(id)) return;
      ids.add(id);
      ensure();
      updateRegistered(env, root, (e) => void (e.ids.includes(id) || e.ids.push(id)));
    },
    created: (rel) => {
      ensure();
      updateRegistered(env, root, (e) => void (e.metas.includes(rel) || e.metas.push(rel)));
    },
  };
}

/** Undo: the folder is no longer this sync's. Its saved versions stay; it says where, and how to revoke the key. */
function undo(deps: NotesDeps, root: string, stateDir: string): number {
  const lock = lockFolder(stateDir, root);
  try {
    unregisterFolder(deps.env, root);
    for (const name of readdirSafe(stateDir)) if (name !== 'versions' && name !== 'lock') rmSync(join(stateDir, name), { recursive: true, force: true });
    deps.line('the notes sync no longer syncs ' + root + '; stop its service if it runs as one');
    if (readdirSafe(join(stateDir, 'versions')).length) deps.line('the saved earlier versions of the notes are in ' + join(stateDir, 'versions'));
    deps.line('to stop the key working: in Moss Next, Settings, Agents, revoke the key the notes sync used');
  } finally {
    lock.release();
  }
  return 0;
}

const readdirSafe = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};
