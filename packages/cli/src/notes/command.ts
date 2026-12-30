// moss-multi notes: the notes sync for one folder of moss notes (service.ts), from a terminal or as a login service.
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { Api } from '../api.ts';
import { CliError } from '../errors.ts';
import { checkFolder, lockFolder, stateDirFor } from './folder.ts';
import { restRemote } from './remote.ts';
import { NotesSync } from './service.ts';
import { firstCopyLine, NotesService, readFirstCopy } from './service-loop.ts';

export const NOTES_USAGE = [
  '  notes sync <folder> [--state <dir>] [--json] one pass of the notes sync over a folder of moss notes: each note',
  '                                               keeps its meta.json id on the server, and saves go both ways passage',
  '                                               by passage; what waits for you is listed (notes status)',
  '  notes watch <folder> [--state <dir>]         the notes sync as a service, until stopped; one folder, one writer',
  '  notes status <folder> [--json]               whether the first copy is complete, and what waits for you: passages',
  '                                               kept both ways, put-backs, gone notes',
  '  notes put-back <folder> <note.md> [--version <n>]',
  '                                               put back a note file\'s earlier version (the latest by default)',
  '  notes versions <folder> <note.md>            the earlier versions the sync kept of a note file',
  '                                               The sync keeps its state and earlier versions outside the folder',
  '                                               (MOSS_MULTI_NOTES_STATE, or --state); sync and watch refuse it',
  '',
].join('\n');

export interface NotesDeps {
  env: Record<string, string | undefined>;
  cwd: () => string;
  api: (signal?: AbortSignal) => Api;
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
  const parsed = flags(rest, ['state', 'version'], ['json']);
  const [folderArg, noteArg] = parsed.positionals;
  if (!sub || !folderArg) throw new CliError(1, 'usage:\n' + NOTES_USAGE);
  const folder = resolve(deps.cwd(), folderArg);
  const state = parsed.flags.get('state');
  const stateDir = typeof state === 'string' ? resolve(deps.cwd(), state) : stateDirFor(deps.env, folder);
  const root = checkFolder(folder, stateDir);
  const open = (client: Api) => new NotesSync({ root, stateDir, remote: restRemote(client) });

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
    else for (const w of waiting) deps.line(w.rel + ': ' + w.what + ': ' + w.why + (w.suggestion ? ' (a suggestion in the app)' : w.comment ? ' (a comment in the app)' : ''));
    return 0;
  }
  if (sub === 'versions' || sub === 'put-back') {
    if (!noteArg) throw new CliError(1, 'usage: moss-multi notes ' + sub + ' <folder> <note.md>');
    const rel = relative(root, isAbsolute(noteArg) ? noteArg : resolve(deps.cwd(), noteArg));
    const sync = open(deps.api());
    const st = sync.noteOf(rel) ?? sync.noteOf(noteArg);
    if (!st) throw new CliError(1, noteArg + ' is not a note this sync follows');
    if (sub === 'versions') {
      const all = sync.versions.list(st.docId);
      if (!all.length) deps.line('no earlier versions');
      for (const n of all) deps.line(String(n) + '  ' + join(stateDir, 'versions', st.docId, n + '.md'));
      return 0;
    }
    const lock = lockFolder(stateDir, root);
    try {
      const v = parsed.flags.get('version');
      const n = sync.putBack(st.docId, typeof v === 'string' ? Number(v) : undefined);
      if (n === null) throw new CliError(1, 'no such earlier version');
      deps.line('put back version ' + n + ' of ' + st.rel + '; the sync reads it as a save of the file');
    } finally {
      lock.release();
    }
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
  const lock = lockFolder(stateDir, root);
  try {
    const client = deps.api(signal);
    const sync = open(client);
    const service = new NotesService({ sync, client, signal, log: deps.stderr });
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
  } finally {
    lock.release();
    unhook();
  }
}
