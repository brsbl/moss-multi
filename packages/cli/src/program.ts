// The moss-multi command surface (A§17). `runCli` returns the exit code: 0 clean, 1 other, 2 failed hunks,
// 3 degenerate. Output that is content (`cat`) is written as raw bytes; everything else is one line per record.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { ASSET_DIR } from '@moss-multi/protocol/media';
import { parseAreaArg } from '@moss-multi/protocol/picture-area';
import type { PushRequest, PushResponse } from '@moss-multi/protocol/push';
import { TRASH_COPY, TRASHED_ACTION } from '@moss-multi/protocol/retention';
import { createApi, pushRefusal, type Api, type ApiOptions } from './api.ts';
import { clearCredentials, configPath, deviceLogin, normalizeServer, resolveConfig, writeConfig } from './config.ts';
import { resolveDocId } from './docref.ts';
import { CliError, EXIT } from './errors.ts';
import { fieldSafe, jsonSafe, redact, ttySafe } from './output.ts';
import { noteMedia, rewriteRefs } from './media.ts';
import { exactPattern, noteFolderName, parseScope, readScope, SCOPE_FILE, scopePath } from './scope.ts';
import { notesCommand, NOTES_USAGE } from './notes/command.ts';
import { notesOwner } from './notes/folder.ts';
import { adopt, describe, readSidecar, syncExitCode, syncOnce, type SyncResult, watchLoop, workspaceScope } from './sync.ts';
import {
  confined, ensureStateDir, ensureTaintStore, findRoot, foldsAt, localName, lockWorkspace, metaForFile, notInNested, pinRoot, probeFoldsCase, readBase, readConfined, readMeta, readStateFile,
  recordPull, resetRootPins, sha256Hex, writeStateFile,
} from './workspace.ts';

export interface ProgramDeps {
  env?: Record<string, string | undefined>;
  cwd?: () => string;
  fetchImpl?: typeof fetch;
  /** Raw stdout: content is written as given, lines carry their own newline. */
  stdout?: (chunk: Uint8Array | string) => void;
  stderr?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  openUrl?: (url: string) => void;
  /** Whether the volume under a workspace root folds case (APFS and NTFS do by default); probed when absent. */
  foldsCase?: (root: string) => boolean;
  /** Stops `watch`; SIGINT and SIGTERM when absent. */
  signal?: AbortSignal;
  /** Asks a yes-or-no question (`scope confirm`); a terminal prompt when absent, and no without a terminal. */
  confirm?: (question: string) => Promise<boolean>;
  /** Reads all of stdin (`login --key -`); process.stdin when absent. */
  stdin?: () => Promise<string>;
}

export const AGENT_KEY_PREFIX = 'mm_sk_';
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;
const ROLES: Record<string, string> = {
  view: 'viewer', viewer: 'viewer', comment: 'commenter', commenter: 'commenter', suggest: 'suggester', suggester: 'suggester',
  edit: 'editor', editor: 'editor',
};

/** Stamped by build.mjs into the bundle: the package version and the commit it was built from. */
declare const MOSS_MULTI_BUILD: { version: string; commit: string; node: string } | undefined;
export const BUILD = typeof MOSS_MULTI_BUILD === 'undefined' ? { version: '0.0.0', commit: 'unbundled', node: '' } : MOSS_MULTI_BUILD;

export const USAGE = `moss-multi: pull, push and manage moss-multi notes from a terminal.

  login [--key - | --key <mm_sk_...>] [--server <url>]
                                               sign in (device flow in the browser, or an agent key; --key -
                                               reads it from stdin, keeping it off the command line)
  logout                                       forget the stored credentials
  whoami                                       who the CLI acts as
  list [--json]                                the docs you can open
  vaults [--json]                              your vaults
  cat <doc>                                    the doc's markdown, byte for byte
  new <title> [--folder <id>] [--json]         create an empty doc; prints its id
  add <file.md> [--title <t>] [--folder <id>] [--moss] [--json]
                                               create a doc from a local file; prints its id. With --title, a
                                               first line "# <title>" is the title, not a heading. --moss imports
                                               a moss note: its "# Title" line names it, its comments.json comes
                                               too. In a workspace the file is tracked, as sync would
  url <doc>                                    the doc's web address
  mv <doc> <new title>                         rename a doc
  rm <doc> [--json]                            move a doc to Trash
  pull <doc> [file] [--force]                  write the doc to a file and track it here
  push <file> [--suggest] [--force]            merge your edits to a pulled file into the doc
  init [dir]                                   make a folder a workspace, so sync and watch may use it
  init [dir] --scope [--allow <glob>]... [--follow <note>]... [--deny <glob>]... [--depth <n>]
                                               also write .moss-multi/scope.json: sync then takes only the notes
                                               --allow matches, and pulls those the --follow notes link to (depth
                                               hops out, re-read every pass), never what --deny matches
  scope confirm [--yes <path>...]              list the notes --follow reaches that --allow does not cover (a
                                               link that came in a sync is marked) and, on a yes at the prompt,
                                               add them to allow; without a terminal, --yes adds exactly the
                                               paths named. Only allow uploads: a note only follow reaches is
                                               pulled but never sent ("follow-only")
  scope replica                                print the scope.json for a replica of this workspace's notes: its
                                               follow, depth and deny, plus a deny entry for each title its
                                               followed notes link to that a denied note goes by
  sync [dir] [--force] [--json]                pull and push every tracked file; an untracked .md becomes a
                                               doc; deleting a file here never deletes the doc. With a scope,
                                               only notes in it, and a note follow reaches that only the server
                                               holds is pulled; --json counts the rest as "out-of-scope"
  watch [dir] [--interval <s>]                 sync on every change and every 60 s, until Ctrl+C
${NOTES_USAGE}  history <doc> [--json]                       the doc's versions
  comments <doc> [--json]                      the doc's comment threads
  suggestions <doc> [--json]                   the doc's open suggestions
  snapshot <doc> <name>                        save a named version
  comment <doc> <text> (--quote <text> | --reply <comment id> | --picture <src> | --area <x,y,w,h>)
                                               --picture comments on the picture with that source, --area on
                                               part of it, each 0 to 1 from its top-left; --area alone needs the
                                               note to hold one picture
  share <doc> <email | agent id> [--role view|comment|suggest|edit]
  --version                                    the version and the commit it was built from

<doc> is a doc id, its URL, or the start of its title. Credentials: MOSS_MULTI_API_KEY, MOSS_MULTI_SERVER, or the
config file that \`login\` writes. Exit codes: 0 done, 1 error, 2 a push left failed hunks, 3 a push was refused as degenerate.

A note holds at most 1.02 million characters of text and 165,000 pieces of structure (every line, list item and table
cell, and its past edits), and a push or a new note carries at most 4 MB of markdown. A push, add or sync past a limit
lands nothing and says which limit it met.
`;

interface Parsed {
  positionals: string[];
  flags: Map<string, string | true>;
}

/** `--flag value`, `--flag=value` and boolean `--flag`; `--` ends flags. Unknown flags are errors. */
export function parseArgs(args: string[], booleans: string[], values: string[]): Parsed {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--') || arg === '-') {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = arg.slice(2, eq < 0 ? undefined : eq);
    if (booleans.includes(name)) {
      if (eq >= 0) throw new CliError(1, `--${name} takes no value`);
      flags.set(name, true);
    } else if (values.includes(name)) {
      const value = eq >= 0 ? arg.slice(eq + 1) : args[++i];
      if (value === undefined) throw new CliError(1, `--${name} needs a value`);
      flags.set(name, value);
    } else {
      throw new CliError(1, `unknown option --${name}`);
    }
  }
  return { positionals, flags };
}

const value = (parsed: Parsed, name: string): string | undefined => {
  const flag = parsed.flags.get(name);
  return typeof flag === 'string' ? flag : undefined;
};

function arity(parsed: Parsed, min: number, max: number, usage: string): string[] {
  if (parsed.positionals.length < min || parsed.positionals.length > max) throw new CliError(1, `usage: moss-multi ${usage}`);
  return parsed.positionals;
}

/** Moss's mention encoding (U+2063 `@person:Name` U+2062 id U+2064) as the `@Name` a person reads. */
const readable = (text: string) => text.replace(/\u2063@person:([^\u2062\u2063\u2064]*)\u2062[^\u2062\u2063\u2064]*\u2064/g, '@$1');

/** CRLF becomes LF at the boundary (A§17). */
const toLf = (text: string) => text.replace(/\r\n?/g, '\n');
const decoder = new TextDecoder('utf-8', { fatal: false });

/** Why `url` may not carry a credential, or null when it may: https, or plain http only to this machine. */
function transportRefusal(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `not a server URL: ${url}`;
  }
  // Credentials travel in plaintext over http, so it is allowed only to this machine.
  if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && LOOPBACK.test(parsed.hostname))) return null;
  return `not a server URL: ${url}; use https:// (plain http:// is allowed only for localhost)`;
}

/** A server-supplied field inside a one-line record. */
const f = fieldSafe;

export async function runCli(args: string[], deps: ProgramDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? (() => process.cwd());
  const fetchImpl = deps.fetchImpl ?? fetch;
  const foldsCase = deps.foldsCase ?? probeFoldsCase;
  // A workspace root's identity is recorded once per command, so one moved or swapped mid-command fails closed.
  resetRootPins();
  const stdout = deps.stdout ?? ((chunk) => process.stdout.write(chunk));
  const rawStderr = deps.stderr ?? ((line) => process.stderr.write(`${line}\n`));
  // Everything but `cat` and the usage text goes through these: credentials redacted, control characters escaped.
  const secrets = new Set<string>();
  const known = resolveConfig(env);
  for (const secret of [known.apiKey, known.sessionToken]) if (secret) secrets.add(secret);
  const line = (text: string) => stdout(`${ttySafe(redact(text, secrets))}\n`);
  const stderr = (text: string) => rawStderr(ttySafe(redact(text, secrets)));
  const json = (data: unknown) => stdout(`${jsonSafe(redact(JSON.stringify(data, null, 2), secrets))}\n`);
  const ask = deps.confirm ?? (async (question: string) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return /^y(es)?$/i.test((await prompt.question(question)).trim());
    } finally {
      prompt.close();
    }
  });

  const readStdin = deps.stdin ?? (async () => {
    if (process.stdin.isTTY) process.stderr.write('paste the agent key, then press Enter and Ctrl+D\n');
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
    return Buffer.concat(chunks).toString('utf8');
  });

  const server = (override?: string): string => {
    const url = override ? normalizeServer(override) : resolveConfig(env).serverUrl;
    if (!url) throw new CliError(1, 'no server: set MOSS_MULTI_SERVER or run `moss-multi login --server <url>`');
    const refused = transportRefusal(url);
    if (refused) throw new CliError(1, refused);
    return url;
  };
  const api = (signal?: AbortSignal, more: Pick<ApiOptions, 'uploadRetries'> = {}): Api => {
    const config = resolveConfig(env);
    return createApi({ serverUrl: server(), token: config.apiKey ?? config.sessionToken, fetchImpl, ...(signal ? { signal } : {}), ...more });
  };
  /** A command that finishes with a code other than 0 sets it here (`sync`); a CliError carries its own. */
  let exitCode: number = EXIT.ok;
  const docUrl = (client: Api, id: string) => `${client.serverUrl}/d/${encodeURIComponent(id)}`;
  /** A note's media results, one line each (`toStderr`: all of them, when stdout carries the answer); a failure fails the command. */
  const reportMedia = (results: SyncResult[], toStderr = false) => {
    for (const result of results) (toStderr || result.action === 'failed' ? stderr : line)(describe(result));
    if (results.some((result) => result.action === 'failed')) exitCode = EXIT.other;
  };
  /** Refuses a path the workspace's scope does not admit (for `upload`, does not send), before it is read or written. */
  const inScope = (root: string, rel: string, what: 'upload' | 'write a doc to') => {
    const scope = workspaceScope(root, foldsCase(root));
    if (!scope) return undefined;
    if (!scope.admits(rel)) throw new CliError(1, `${rel} is outside this workspace's scope (.moss-multi/${SCOPE_FILE}), so moss-multi does not ${what} it`);
    if (what === 'upload' && !scope.uploads(rel)) throw new CliError(1, `${rel} is not in this workspace's scope allow list, so moss-multi does not upload it; \`moss-multi scope confirm\` adds the notes follow reaches`);
    return scope;
  };
  /**
   * The workspace for `sync` and `watch`: the one holding `dir` (default the working directory). They never make
   * one: a folder becomes a workspace through `init` or `pull`, so a stray `sync` cannot upload a code repository.
   */
  const workspaceAt = (dir?: string): string => {
    const start = resolve(cwd(), dir ?? '.');
    if (!existsSync(start)) throw new CliError(1, `no such directory: ${dir ?? start}`);
    refuseNotesFolder(start);
    const root = findRoot(start);
    if (!root) throw new CliError(1, `${dir ?? start} is not in a moss-multi workspace; run \`moss-multi init\` in the folder to sync, or \`moss-multi pull <doc>\` there`);
    refuseNotesFolder(root);
    return root;
  };
  /** sync and watch rewrite whole notes, so they never run on a folder the notes sync owns. */
  const refuseNotesFolder = (path: string) => {
    const owned = notesOwner(env, path);
    if (owned) throw new CliError(1, owned + ' is synced by `moss-multi notes`, which writes it passage by passage; sync and watch do not run on it');
  };

  const commands: Record<string, (rest: string[]) => Promise<number | void>> = {
    async login(rest) {
      const parsed = parseArgs(rest, [], ['key', 'server']);
      arity(parsed, 0, 0, 'login [--key - | --key <mm_sk_...>] [--server <url>]');
      const serverUrl = server(value(parsed, 'server'));
      let key = value(parsed, 'key');
      if (key === '-') {
        key = (await readStdin()).trim();
        if (!key) throw new CliError(1, 'no agent key on stdin');
      }
      if (key) secrets.add(key);
      if (key !== undefined) {
        if (!key.startsWith(AGENT_KEY_PREFIX)) throw new CliError(1, `an agent key starts with ${AGENT_KEY_PREFIX}; mint one in Settings → Agents`);
        const me = await createApi({ serverUrl, token: key, fetchImpl }).me();
        writeConfig(env, { serverUrl, apiKey: key });
        line(`signed in as agent ${f(me.name)}; key saved to ${configPath(env)}`);
        return;
      }
      const token = await deviceLogin(serverUrl, { fetchImpl, out: line, ...(deps.sleep ? { sleep: deps.sleep } : {}), ...(deps.openUrl ? { openUrl: deps.openUrl } : {}) });
      secrets.add(token);
      const me = await createApi({ serverUrl, token, fetchImpl }).me();
      writeConfig(env, { serverUrl, sessionToken: token });
      line(`signed in as ${f(me.email ?? me.name)}; session saved to ${configPath(env)}`);
    },

    async logout(rest) {
      arity(parseArgs(rest, [], []), 0, 0, 'logout');
      const { hadCredentials, sessionToken } = clearCredentials(env);
      const serverUrl = resolveConfig(env).serverUrl;
      // The session goes out as a bearer, so only over https or to this machine; it is forgotten here either way.
      const refused = sessionToken && serverUrl ? transportRefusal(serverUrl) : null;
      if (refused) stderr(`remote sign-out was not attempted (${refused}); the session ends when it expires`);
      else if (sessionToken && serverUrl) {
        // Say so if the server did not end it.
        const ended = await createApi({ serverUrl, token: sessionToken, fetchImpl }).signOut().catch(() => false);
        if (!ended) stderr(`the server at ${serverUrl} did not confirm the sign-out; the session ends when it expires`);
      }
      line(hadCredentials ? 'signed out' : 'not signed in');
      if (env.MOSS_MULTI_API_KEY) stderr('MOSS_MULTI_API_KEY is still set in your environment');
    },

    async whoami(rest) {
      arity(parseArgs(rest, [], []), 0, 0, 'whoami');
      const me = await api().me();
      line(me.type === 'agent' ? `agent ${f(me.name)} (${f(me.id)})` : `${f(me.email ?? me.name)} (${f(me.id)})`);
    },

    async list(rest) {
      const parsed = parseArgs(rest, ['json'], []);
      arity(parsed, 0, 0, 'list [--json]');
      const docs = await api().listDocs();
      if (parsed.flags.has('json')) return json(docs);
      for (const doc of docs) line(`${f(doc.id)}  ${f(doc.title.trim()) || 'Untitled'}`);
    },

    async vaults(rest) {
      const parsed = parseArgs(rest, ['json'], []);
      arity(parsed, 0, 0, 'vaults [--json]');
      const vaults = await api().listVaults();
      if (parsed.flags.has('json')) return json(vaults);
      for (const vault of vaults) line(`${f(vault.id)}  ${f(vault.name)}${vault.owned ? '' : ` (${f(vault.role)})`}`);
    },

    async cat(rest) {
      const [ref] = arity(parseArgs(rest, [], []), 1, 1, 'cat <doc>');
      const client = api();
      stdout(await client.content(await resolveDocId(client, ref)));
    },

    async new(rest) {
      const parsed = parseArgs(rest, ['json'], ['folder']);
      const [title] = arity(parsed, 1, 1, 'new <title> [--folder <id>] [--json]');
      const client = api();
      const folderId = value(parsed, 'folder');
      const { doc } = await client.create({ title, ...(folderId ? { folderId } : {}) });
      if (parsed.flags.has('json')) return json({ ...doc, url: docUrl(client, doc.id) });
      line(doc.id);
    },

    async add(rest) {
      const parsed = parseArgs(rest, ['json', 'moss'], ['title', 'folder']);
      const [file] = arity(parsed, 1, 1, 'add <file.md> [--title <t>] [--folder <id>] [--moss] [--json]');
      const path = resolve(cwd(), file);
      const workspace = findRoot(cwd());
      const root = workspace ?? pinRoot(cwd());
      notInNested(root, confined(root, path));
      const moss = parsed.flags.has('moss');
      const title = value(parsed, 'title');
      const folderId = value(parsed, 'folder');
      const client = api();
      let doc: { id: string; title: string };
      if (workspace) {
        // In a workspace the file is tracked at once, as sync would, so a later sync makes no second doc.
        const rel = confined(workspace, path);
        const scope = inScope(workspace, rel, 'upload');
        const lock = await lockWorkspace(workspace);
        try {
          if (metaForFile(workspace, rel, foldsCase(workspace))) throw new CliError(1, `${rel} is already tracked here; \`moss-multi sync\` sends its edits`);
          ensureTaintStore(workspace);
          const adopted = await adopt({ root: workspace, client, folds: foldsCase(workspace), ...(scope ? { scope } : {}) }, rel, {
            moss, keepName: true, ...(title !== undefined ? { title, titleLine: true } : {}), ...(folderId ? { folderId } : {}),
          });
          doc = adopted.doc;
          reportMedia(adopted.media, true);
        } finally {
          lock.release();
        }
      } else {
        const markdown = toLf(decoder.decode(readConfined(root, path)));
        const stem = basename(path, extname(path));
        const comments = moss ? readSidecar(root, path) : undefined;
        // A moss note is named by its "# Title" line; any other file by --title or its stem, and only --title lifts a
        // first line that repeats it.
        const created = await client.create({
          ...(title !== undefined ? { title } : moss ? {} : { title: stem }), markdown, ...(moss || title !== undefined ? { titleLine: true } : {}),
          ...(comments ? { comments } : {}), ...(folderId ? { folderId } : {}),
        });
        doc = created.doc;
        // A moss note with no title line takes its file's stem.
        if (!doc.title.trim()) doc = { ...doc, ...(await client.rename(doc.id, stem)) };
        // Its media follow; a file stored under another name moves the doc's reference too.
        const media = await noteMedia({ root, client, folds: foldsCase(root) || foldsAt(path), upload: true }, doc.id, path);
        if (media.renames.size > 0) {
          const base = created.content ?? decoder.decode(await client.content(doc.id, true));
          const pushed = await client.push(doc.id, { newText: rewriteRefs(base, media.renames), baseHash: sha256Hex(base), baseText: base });
          if (!pushed.ok) media.results.push({ docId: doc.id, file: confined(root, path), action: 'failed', message: `the doc still references the old media names: push refused (${pushRefusal(pushed)})` });
        }
        reportMedia(media.results, true);
      }
      if (parsed.flags.has('json')) return json({ ...doc, url: docUrl(client, doc.id) });
      line(doc.id);
    },

    async url(rest) {
      const [ref] = arity(parseArgs(rest, [], []), 1, 1, 'url <doc>');
      const client = api();
      line(docUrl(client, await resolveDocId(client, ref)));
    },

    async mv(rest) {
      const [ref, title] = arity(parseArgs(rest, [], []), 2, 2, 'mv <doc> <new title>');
      const client = api();
      const doc = await client.rename(await resolveDocId(client, ref), title);
      line(`renamed to "${f(doc.title)}"`);
    },

    async rm(rest) {
      const parsed = parseArgs(rest, ['json'], []);
      const [ref] = arity(parsed, 1, 1, 'rm <doc> [--json]');
      const client = api();
      const id = await resolveDocId(client, ref);
      await client.trash(id);
      if (parsed.flags.has('json')) return json({ id, ...TRASHED_ACTION });
      line(TRASH_COPY.cliTrashed);
    },

    async pull(rest) {
      const parsed = parseArgs(rest, ['force'], []);
      const [ref, fileArg] = arity(parsed, 1, 2, 'pull <doc> [file] [--force]');
      const client = api();
      const root = findRoot(cwd()) ?? pinRoot(cwd());
      // A scope file that cannot be read stops the pull before any request.
      readScope(root);
      const id = await resolveDocId(client, ref);
      const tracked = readMeta(root, id);
      if (tracked?.mode === 'moss') throw new CliError(1, `${tracked.file} is a moss note kept in moss format; \`moss-multi sync\` pulls and pushes it`);
      let rel: string;
      if (fileArg !== undefined) rel = confined(root, resolve(cwd(), fileArg));
      else if (tracked) rel = confined(root, tracked.file);
      else {
        const row = (await client.listDocs()).find((doc) => doc.id === id);
        rel = confined(root, resolve(cwd(), row ? localName(row.filename, row.title) : `${id}.md`));
      }
      notInNested(root, rel);
      const scope = inScope(root, rel, 'write a doc to');
      const target = join(root, rel);
      // What the file must still hold when it is replaced: --force replaces anything, otherwise only the base or nothing.
      let expectHash: string | null | undefined;
      if (parsed.flags.has('force')) expectHash = undefined;
      else if (existsSync(target)) {
        const owner = metaForFile(root, target, foldsCase(root));
        if (owner && owner.docId !== id) throw new CliError(1, `${rel} tracks another doc (${owner.docId}); pull into another file or use --force`);
        if (!owner) throw new CliError(1, `${rel} exists and is not tracked; pull into another file or use --force`);
        if (sha256Hex(readConfined(root, rel)) !== owner.baseHash) throw new CliError(1, `${rel} has local edits; push them first or use --force`);
        expectHash = owner.baseHash;
      } else expectHash = null;
      const bytes = await client.content(id);
      recordPull(root, id, rel, bytes, expectHash, foldsCase(root));
      line(`pulled ${rel} (${bytes.byteLength} bytes)`);
      reportMedia((await noteMedia({ root, client, download: true, ...(scope ? { denies: scope.denies } : {}) }, id, rel)).results);
    },

    async push(rest) {
      const parsed = parseArgs(rest, ['suggest', 'force'], []);
      const [fileArg] = arity(parsed, 1, 1, 'push <file> [--suggest] [--force]');
      const path = resolve(cwd(), fileArg);
      if (!existsSync(path)) throw new CliError(1, `no such file: ${fileArg}`);
      const root = findRoot(cwd());
      const meta = root ? metaForFile(root, path, foldsCase(root)) : null;
      if (!root || !meta) throw new CliError(1, `${fileArg} is not tracked here: \`moss-multi pull <doc> ${fileArg}\` first`);
      if (meta.mode === 'moss') throw new CliError(1, `${meta.file} is a moss note kept in moss format; \`moss-multi sync\` pulls and pushes it`);
      notInNested(root, meta.file);
      const scope = inScope(root, meta.file, 'upload');
      const client = api();
      // Its media first, so a pushed reference finds its file; a file stored under another name moves the reference.
      const scoped = scope ? { denies: scope.denies, reads: scope.admits, sends: (name: string) => scope.sendsAsset(meta.file, join(dirname(meta.file), ASSET_DIR, name)) } : {};
      reportMedia((await noteMedia({ root, client, folds: foldsCase(root), upload: true, ...scoped }, meta.docId, path)).results);
      const local = readConfined(root, path);
      if (sha256Hex(local) === meta.baseHash) {
        line(`${meta.file}: nothing to push`);
        return;
      }
      const request: PushRequest = {
        newText: toLf(decoder.decode(local)),
        baseHash: meta.baseHash,
        ...(parsed.flags.has('suggest') ? { suggest: true } : {}),
        ...(parsed.flags.has('force') ? { force: true } : {}),
      };
      let response: PushResponse = await client.push(meta.docId, request);
      if (!response.ok && response.reason === 'base-missing') {
        response = await client.push(meta.docId, { ...request, baseText: decoder.decode(readBase(root, meta.docId)) });
      }
      if (!response.ok) {
        if (response.reason === 'degenerate') {
          throw new CliError(EXIT.degenerate, `push refused: it deletes ${Math.round(response.deletedRatio * 100)}% of the doc; pull again, or push with --force`);
        }
        if (response.reason === 'rate-limited') throw new CliError(1, `push refused: rate limited${response.retryAfterSec ? `; try again in ${response.retryAfterSec} s` : ''}`);
        if (response.reason === 'too-large' || response.reason === 'push-unverified' || response.reason === 'suggest-refused') {
          throw new CliError(1, `push refused: ${f(pushRefusal(response))}`);
        }
        if (response.reason === 'forbidden') {
          throw new CliError(1, parsed.flags.has('suggest')
            ? 'push refused: you can\'t suggest changes to this doc (it needs suggest access or more)'
            : 'push refused: you can\'t edit this doc (it needs edit access); with suggest access, push with --suggest');
        }
        throw new CliError(1, `push refused: ${f(String(response.reason))}`);
      }
      if (response.mode === 'suggest') {
        // The doc is unchanged until someone accepts, so the file and its base stay as they are.
        line(`suggested ${meta.file} (suggestion ${f(response.suggestionId)})`);
        const left = response.failedHunks ?? [];
        for (const hunk of left) stderr(`failed hunk:\n${hunk}`);
        if (left.length > 0) throw new CliError(EXIT.failedHunks, `${left.length} hunk(s) could not be placed and are not in the suggestion`);
        return;
      }
      if (parsed.flags.has('suggest') && response.applied === 0) {
        // The server made no suggestion (nothing to suggest, or no hunk placed): the file and its base stay as they are.
        for (const hunk of response.failedHunks) stderr(`failed hunk:\n${hunk}`);
        if (response.failedHunks.length > 0) {
          throw new CliError(EXIT.failedHunks, `nothing was suggested: ${response.failedHunks.length} hunk(s) could not be placed; pull again and re-apply them`);
        }
        line(`${meta.file}: nothing was suggested; the push changes nothing in the doc`);
        return;
      }
      if (response.failedHunks.length > 0) {
        for (const hunk of response.failedHunks) stderr(`failed hunk:\n${hunk}`);
        throw new CliError(EXIT.failedHunks, `push partly applied: ${response.failedHunks.length} hunk(s) failed; pull again and re-apply them`);
      }
      // The merged doc becomes the file and the new base.
      const merged = await client.content(meta.docId);
      try {
        // The file named, which on a volume that folds case may spell the tracked path differently.
        recordPull(root, meta.docId, confined(root, path), merged, sha256Hex(local), foldsCase(root));
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        throw new CliError(1, `pushed ${meta.file} (${response.applied} change(s) applied), but it was edited during the push, so it was left as it is; push again to send the newer edits`);
      }
      line(`pushed ${meta.file}: ${response.applied} change(s) applied`);
    },

    async init(rest) {
      // --allow, --follow and --deny repeat, so they are gathered before the rest is parsed.
      const lists: Record<'allow' | 'follow' | 'deny', string[]> = { allow: [], follow: [], deny: [] };
      let depth: string | undefined;
      const others: string[] = [];
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i]!;
        if (arg === '--') {
          others.push(...rest.slice(i));
          break;
        }
        const eq = arg.indexOf('=');
        const name = arg.startsWith('--') ? arg.slice(2, eq < 0 ? undefined : eq) : '';
        if (name !== 'allow' && name !== 'follow' && name !== 'deny' && name !== 'depth') {
          others.push(arg);
          continue;
        }
        const given = eq >= 0 ? arg.slice(eq + 1) : rest[++i];
        if (given === undefined) throw new CliError(1, `--${name} needs a value`);
        if (name === 'depth') depth = given;
        else lists[name].push(given);
      }
      const parsed = parseArgs(others, ['scope'], []);
      const usage = 'init [dir] [--scope [--allow <glob>]... [--follow <note>]... [--deny <glob>]... [--depth <n>]]';
      const [dir] = arity(parsed, 0, 1, usage);
      const scoped = parsed.flags.has('scope');
      if (!scoped && (depth !== undefined || Object.values(lists).some((list) => list.length > 0))) throw new CliError(1, `--allow, --follow, --deny and --depth go with --scope: moss-multi ${usage}`);
      const root = resolve(cwd(), dir ?? '.');
      if (!existsSync(root)) throw new CliError(1, `no such directory: ${dir ?? root}`);
      refuseNotesFolder(root);
      if (!scoped) {
        ensureStateDir(root);
        ensureTaintStore(root);
        line(`${root} is a moss-multi workspace: \`moss-multi sync\` turns every .md file in it into a doc`);
        return;
      }
      // Checked as sync reads it, so a scope init writes is one sync accepts.
      const scope = parseScope(JSON.stringify({ ...lists, depth: depth === undefined ? 1 : Number(depth) }));
      ensureStateDir(pinRoot(root));
      ensureTaintStore(root);
      if (readStateFile(root, SCOPE_FILE)) throw new CliError(1, `${root} already has a scope; edit .moss-multi/${SCOPE_FILE} to change it`);
      writeStateFile(root, SCOPE_FILE, Buffer.from(`${JSON.stringify({ allow: lists.allow, follow: lists.follow, depth: scope.depth, deny: lists.deny }, null, 2)}\n`));
      line(`${root} is a moss-multi workspace scoped by .moss-multi/${SCOPE_FILE}: \`moss-multi sync\` uploads only the notes it allows, pulls those --follow reaches, and never touches what it denies`);
      if (lists.follow.length) line('`moss-multi scope confirm` lists the notes --follow reaches and adds them to allow, so they upload too');
    },

    async scope(rest) {
      const parsed = parseArgs(rest, ['yes'], []);
      const usage = 'usage: moss-multi scope confirm [--yes <path>...] | scope replica';
      const [action, ...named] = parsed.positionals;
      if (action === 'replica') {
        if (named.length || parsed.flags.size) throw new CliError(1, usage);
        const root = workspaceAt();
        const scope = readScope(root);
        const view = workspaceScope(root, foldsCase(root));
        if (!scope || !view) throw new CliError(1, `${root} has no scope: \`moss-multi init --scope\` makes one`);
        // A replica holds none of the denied notes, so it denies the titles they go by that its notes link to.
        const titled = view.deniedLinks.map(noteFolderName).filter(Boolean).map((name) => `**/${name}`);
        const replica = { allow: ['**'], follow: scope.follow, depth: scope.depth, deny: [...new Set([...scope.deny, ...titled])] };
        parseScope(JSON.stringify(replica));
        stdout(`${JSON.stringify(replica, null, 2)}\n`);
        return;
      }
      if (action !== 'confirm') throw new CliError(1, usage);
      const yes = parsed.flags.has('yes');
      const root = workspaceAt();
      const lock = await lockWorkspace(root);
      try {
        // Read from the local files now: what follow reaches that allow does not cover.
        const view = workspaceScope(root, foldsCase(root));
        if (!view) throw new CliError(1, `${root} has no scope: \`moss-multi init --scope\` makes one`);
        const offered = view.followed.map((note) => ({ ...note, path: scopePath(note.file) }));
        if (offered.length === 0) {
          line('follow reaches no note that allow does not already cover');
          if (named.length) throw new CliError(1, `${named.join(', ')}: not a note follow reaches outside allow, so nothing was added`);
          return;
        }
        line(`follow reaches ${offered.length} note(s) that allow does not cover:`);
        for (const note of offered) {
          const via = note.from.length ? `linked from ${note.from.map(scopePath).join(', ')}` : 'named in follow';
          line(`  ${note.path}  "${note.title}"  ${via}${note.synced ? '  (linked by a synced edit: the link may have come from the server)' : ''}`);
        }
        if (yes && named.length === 0) throw new CliError(1, `--yes adds only the paths it names, so nothing was added: moss-multi scope confirm --yes <path>...`);
        const byPath = new Map(offered.map((note) => [note.path.normalize('NFC'), note.path]));
        const picked: string[] = [];
        for (const path of named) {
          const found = byPath.get(scopePath(path).normalize('NFC'));
          if (!found) throw new CliError(1, `${path} is not a note follow reaches outside allow, so nothing was added`);
          picked.push(found);
        }
        const chosen = picked.length ? [...new Set(picked)] : offered.map((note) => note.path);
        for (const path of chosen.filter((path) => !exactPattern(path))) stderr(`${path}: its path holds * or ?, which allow reads as a pattern, so it is not added`);
        const add = chosen.filter(exactPattern);
        if (add.length === 0) throw new CliError(1, 'nothing was added');
        const agreed = yes || (await ask(`add ${add.length} note(s) to allow in .moss-multi/${SCOPE_FILE}, so they upload? [y/N] `));
        if (!agreed) {
          line('nothing was added (without a terminal: moss-multi scope confirm --yes <path>...)');
          return;
        }
        const raw = JSON.parse(readStateFile(root, SCOPE_FILE)!.toString('utf8')) as Record<string, unknown>;
        const allow = Array.isArray(raw.allow) ? (raw.allow as string[]) : [];
        // Checked as sync reads it before it replaces the file.
        const next = `${JSON.stringify({ ...raw, allow: [...allow, ...add] }, null, 2)}\n`;
        parseScope(next);
        writeStateFile(root, SCOPE_FILE, Buffer.from(next), true);
        line(`added ${add.join(', ')} to allow: ${add.length === 1 ? 'it uploads' : 'they upload'} from the next sync`);
      } finally {
        lock.release();
      }
    },

    async sync(rest) {
      const parsed = parseArgs(rest, ['force', 'json'], []);
      const [dir] = arity(parsed, 0, 1, 'sync [dir] [--force] [--json]');
      const root = workspaceAt(dir);
      const results = await syncOnce({ root, client: api(), folds: foldsCase(root), force: parsed.flags.has('force') });
      if (parsed.flags.has('json')) json(results);
      else {
        for (const result of results) {
          if (result.action === 'failed' || result.action === 'skipped-degenerate' || result.failedHunks) stderr(describe(result));
          else if (result.action !== 'up-to-date') line(describe(result));
        }
        if (results.every((result) => result.action === 'up-to-date' || result.action === 'out-of-scope')) line('everything is up to date');
      }
      exitCode = syncExitCode(results);
    },

    async watch(rest) {
      const parsed = parseArgs(rest, [], ['interval']);
      const [dir] = arity(parsed, 0, 1, 'watch [dir] [--interval <seconds>]');
      const seconds = Number(value(parsed, 'interval') ?? 60);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new CliError(1, '--interval is a number of seconds above 0');
      const root = workspaceAt(dir);
      let signal = deps.signal;
      let unhook = () => {};
      if (!signal) {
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
      // The client stops with watch: a read in flight is aborted, and the pass starts no write after the stop.
      const client = api(signal);
      try {
        await watchLoop({ root, client, folds: foldsCase(root), force: false, signal }, { intervalMs: seconds * 1000, signal, out: line, err: stderr });
      } finally {
        unhook();
      }
    },

    async notes(rest) {
      exitCode = await notesCommand(rest, { env, cwd, api, line, stderr, json, signal: deps.signal, sleep: deps.sleep });
    },

    async history(rest) {
      const parsed = parseArgs(rest, ['json'], []);
      const [ref] = arity(parsed, 1, 1, 'history <doc> [--json]');
      const client = api();
      const versions = await client.versions(await resolveDocId(client, ref));
      if (parsed.flags.has('json')) return json(versions);
      for (const version of versions) line(`${f(version.id)}  ${new Date(version.createdAt).toISOString()}  ${f(version.kind)}${version.name ? `  ${f(version.name)}` : ''}`);
    },

    async snapshot(rest) {
      const [ref, name] = arity(parseArgs(rest, [], []), 2, 2, 'snapshot <doc> <name>');
      const client = api();
      const version = await client.snapshot(await resolveDocId(client, ref), name);
      line(f(version.id));
    },

    async comments(rest) {
      const parsed = parseArgs(rest, ['json'], []);
      const [ref] = arity(parsed, 1, 1, 'comments <doc> [--json]');
      const client = api();
      const comments = await client.comments(await resolveDocId(client, ref));
      if (parsed.flags.has('json')) return json(comments);
      if (comments.length === 0) return line('no comments');
      for (const comment of comments) {
        const state = [comment.resolved ? 'resolved' : '', comment.status === 'orphaned' ? 'detached' : ''].filter(Boolean).join(', ');
        const head = `${comment.parentId ? '  ↳ ' : ''}${f(comment.id)}  ${f(comment.author.name)}${comment.author.type === 'agent' ? ' (agent)' : ''}`;
        line(`${head}: ${f(readable(comment.text))}${state ? `  (${state})` : ''}`);
        if (!comment.parentId && comment.picture) {
          const area = comment.area ? ` area ${[comment.area.x, comment.area.y, comment.area.w, comment.area.h].join(',')}` : '';
          const alt = comment.picture.alt ? ` "${f(comment.picture.alt)}"` : '';
          // The note holds copies of this picture: which one, in reading order.
          const copy = comment.picture.copies ? ` (${comment.picture.copy} of ${comment.picture.copies})` : '';
          line(`    on picture ${f(comment.picture.src)}${alt}${copy}${area}${comment.pictureChanged ? '  (picture changed)' : ''}`);
        } else if (!comment.parentId && comment.pictureLabel !== undefined) {
          // Detached from its picture (cut, moved or deleted): the picture's name and the part, never an empty quote.
          const area = comment.area ? ` area ${[comment.area.x, comment.area.y, comment.area.w, comment.area.h].join(',')}` : '';
          line(`    was on picture "${f(comment.pictureLabel)}"${area}`);
        } else if (!comment.parentId && comment.quote) line(`    on "${f(comment.quote)}"`);
      }
    },

    async suggestions(rest) {
      const parsed = parseArgs(rest, ['json'], []);
      const [ref] = arity(parsed, 1, 1, 'suggestions <doc> [--json]');
      const client = api();
      const suggestions = await client.suggestions(await resolveDocId(client, ref));
      if (parsed.flags.has('json')) return json(suggestions);
      if (suggestions.length === 0) return line('no open suggestions');
      for (const suggestion of suggestions) {
        line(`${f(suggestion.id)}  ${f(suggestion.author.name)}  ${f(suggestion.status)}  ${new Date(suggestion.createdAt).toISOString()}${suggestion.outdated ? '  (outdated)' : ''}`);
      }
    },

    async comment(rest) {
      const parsed = parseArgs(rest, [], ['quote', 'reply', 'picture', 'area']);
      const usage = 'comment <doc> <text> (--quote <text> | --reply <comment id> | --picture <src> | --area <x,y,w,h>)';
      const [ref, text] = arity(parsed, 2, 2, usage);
      const quote = value(parsed, 'quote');
      const reply = value(parsed, 'reply');
      const picture = value(parsed, 'picture');
      const areaArg = value(parsed, 'area');
      const onPicture = picture !== undefined || areaArg !== undefined;
      if ([quote !== undefined, reply !== undefined, onPicture].filter(Boolean).length !== 1) throw new CliError(1, `usage: moss-multi ${usage}`);
      const area = areaArg === undefined ? undefined : parseAreaArg(areaArg);
      if (area === null) throw new CliError(1, '--area is x,y,w,h, each from 0 to 1 of the picture from its top-left, inside the picture');
      const client = api();
      const id = randomBytes(12).toString('base64url');
      const comment = await client.comment(await resolveDocId(client, ref), {
        id,
        text,
        ...(quote !== undefined ? { anchor: { quote } } : onPicture ? { anchor: { kind: 'block' as const, picture: picture ?? '' } } : { parentId: reply }),
        ...(area ? { area } : {}),
      });
      line(f(comment.id));
    },

    async share(rest) {
      const parsed = parseArgs(rest, [], ['role']);
      const [ref, who] = arity(parsed, 2, 2, 'share <doc> <email | agent id> [--role view|comment|suggest|edit]');
      const role = ROLES[value(parsed, 'role') ?? 'view'];
      if (!role) throw new CliError(1, 'the role is view, comment, suggest or edit');
      const client = api();
      const id = await resolveDocId(client, ref);
      if (!who.includes('@')) {
        await client.share(id, { agentId: who, role });
        line(`shared with ${f(who)} as ${role}`);
        return;
      }
      // An email share is an invite: access starts only once its personal link is redeemed, so print that link.
      const answer = await client.share(id, { email: who, role });
      const email = typeof answer.shared?.email === 'string' ? answer.shared.email : who.trim().toLowerCase();
      let url: string | undefined;
      let why = 'the server listed no invite for that email';
      try {
        url = (await client.invites(id)).find((invite) => invite.email.toLowerCase() === email)?.url;
      } catch (error) {
        why = error instanceof Error ? error.message : String(error);
      }
      if (!url) throw new CliError(1, `share incomplete: ${f(email)} is invited as ${role}, but its invite link could not be read (${f(why)}); copy it from the doc's Share dialog`);
      line(`invited ${f(email)} as ${role}; send them ${f(url)}; access starts once they open it signed in with that email`);
    },
  };

  const [command, ...rest] = args;
  try {
    if (!command || command === 'help' || command === '--help' || command === '-h') {
      stdout(USAGE);
      return command ? EXIT.ok : EXIT.other;
    }
    if (command === '--version' || command === 'version') {
      arity(parseArgs(rest, [], []), 0, 0, '--version');
      line(`moss-multi ${BUILD.version} (commit ${BUILD.commit})`);
      return EXIT.ok;
    }
    const run = Object.hasOwn(commands, command) ? commands[command] : undefined;
    if (!run) throw new CliError(1, `unknown command "${command}"; run \`moss-multi help\``);
    await run(rest);
    return exitCode;
  } catch (error) {
    if (error instanceof CliError) {
      // A refusal (it has an HTTP status) may quote the server: it stays on the header's line.
      stderr(`moss-multi: ${error.status === undefined ? error.message : fieldSafe(error.message)}`);
      return error.exitCode;
    }
    stderr(`moss-multi: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT.other;
  }
}

