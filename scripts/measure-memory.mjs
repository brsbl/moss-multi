#!/usr/bin/env node
// DocDO memory in workerd (T3.B31a, T3.B31c, T9.65). A Cloudflare isolate may use 128 MB. Each note at the caps (A§5.1:
// the text cap in prose; the structure cap in one-line paragraphs, list items, the most mixed markdown an import takes,
// and a table imported at 60% of the cap, then grown by appended rows; each structure shape taken on to the cap and its
// headroom by one-character deletions over a socket, where the next deletion must be refused; and a note stored past the
// cap under the earlier limit, taken by deletions to STRUCT_DELETE_CEILING) is created through the real DocDO
// (packages/sync/measure/doc-worker.ts) in a fresh workerd that runs with V8's `--trace-gc` and `--expose-gc`, in
// phases: the create, its debounced save, an export (what the search feed and a download read), each followed by a full
// GC. Every GC line gives the heap before and after it, so a phase's figures are its highest heap in use before a GC
// (garbage included) and its highest heap left after a full GC. Each note runs twice: untraced (the phase table, and the
// note at rest: the heap after the save's full GC) and traced (the DocDO also collects garbage at each named step of a
// server write and an export, so the heap at each step is known; those in-phase collections keep that phase's garbage
// from later gc() calls, so its figures are detail only). Then each phase's need is bisected: the smallest
// `--max-heap-size` it completes under in three of three fresh workerds (create, a wake of the saved note, a save of the
// whole note after a wake, and an export after a wake). The verdict is absolute: every phase of a note at a cap needs at most PHASE_LIMIT_MB and the note at
// rest takes at most REST_LIMIT_MB (at the ceiling, HEAP_BUDGET_MB and REST_BUDGET_MB); each sits within 2% under its cap, encodes within what STATE_CAP_BYTES allows its
// text and structs, and its structs per block (packages/sync/measure/structs-per-block.ts) are held to its block's bound
// (T3.B31b): a plain paragraph 5, a list item 6, a two-cell table row 16. Notes just past each cap must be refused
// with that limit, and a 200 KB note's structs are reported over 100,000 scattered edits. Prints markdown tables (and
// appends them to $GITHUB_STEP_SUMMARY), writes the figures to .cache/measure/memory.json, and exits non-zero when a note
// misses a budget. Linux needs `stdbuf` (coreutils; macOS has its own) so workerd's GC lines arrive as they happen.
// With `<notes> @ <actions>` in MEASURE_MEMORY_CASES, the actions of T9.65 (preview, accept, version, restore, push) are
// measured instead on the notes that have them (measureActions).
// Environment: MEASURE_MEMORY_CASES (a regular expression over the notes' names), MEASURE_MEMORY_PORT (the first port,
// 9910), MEASURE_MEMORY_NEEDS=0 (skip the bisection, and the verdict with it), MEASURE_MEMORY_V8_FLAGS (extra V8 flags
// for the traced run) and MEASURE_MEMORY_DUMP (a file for the traced run's GC log).
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bundle } from './measure-converter.mjs';
import { STATE_BYTES_PER_STRUCT, STRUCT_CAP, STRUCT_DELETE_CEILING, STRUCT_HEADROOM, TEXT_CHAR_CAP } from '../packages/protocol/src/limits.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const OUT = join(REPO, '.cache/measure');
const NAME = 'docdo-memory';
export const ISOLATE_LIMIT_MB = 128;
/**
 * The absolute budgets a note at the caps is held to (T3.B31c, A§5.1): every phase (create, wake, export) completes
 * under a 96 MB V8 heap and the note at rest stays under 64 MB, each with 10% to spare.
 */
export const HEAP_BUDGET_MB = 96;
export const REST_BUDGET_MB = 64;
export const BUDGET_MARGIN = 0.1;
export const PHASE_LIMIT_MB = HEAP_BUDGET_MB * (1 - BUDGET_MARGIN);
export const REST_LIMIT_MB = REST_BUDGET_MB * (1 - BUDGET_MARGIN);
/**
 * The most structs a note may reach by deletions (or by formats and properties) past the structure cap (coordinator
 * ruling 2). A note there spends the budgets' margin, so it is held to HEAP_BUDGET_MB and REST_BUDGET_MB themselves.
 */
export const STRUCT_CEILING = STRUCT_CAP + STRUCT_HEADROOM;
/**
 * The structure limit before it was lowered (owner ruling 2026-12-06): a note stored then may hold up to this many
 * structs, and deletions take it on to STRUCT_DELETE_CEILING. Its notes are held to HEAP_BUDGET_MB and REST_BUDGET_MB, as
 * a note at the ceiling is, for what they still do: wake, save and export.
 */
export const EARLIER_STRUCT_CAP = 165_000;
/** The resolution, in characters, of the most mixed markdown an import takes. */
const MIXED_STEP_CHARS = 10_000;
/** How close to its cap a note at a cap must be: within 2% below it. */
export const AT_CAP = 0.98;
const REQUEST_TIMEOUT_MS = 300_000;
/** y-partyserver saves 2 s after the last update; the save compacts the note's rows. */
const SAVE_WAIT_MS = 4_000;
const PHASES = ['create', 'save', 'export'];

const requireFromSync = createRequire(join(REPO, 'packages/sync/package.json'));
const WORKERD = createRequire(requireFromSync.resolve('wrangler'))('workerd').default;

/** The most structs a block of each kind may cost (T3.B31b): a plain paragraph, a list item, a two-cell table row. */
export const STRUCT_BOUNDS = { paragraph: 5, 'list item': 6, 'table row': 16 };

/**
 * The notes measured, as POST /api/docs receives them (`markdown`, or `make` once the largest table an import accepts
 * is known): the notes at the caps in each shape, which the absolute budgets hold (`budget`) and whose size is checked
 * against the cap they sit at (`cap`: 'text' or 'structure'); the kind of block whose struct bound holds them (`block`);
 * a table imported as large as the converter takes it, then grown by appended rows to the structure cap (`grow`); notes
 * just past a cap, which the create must refuse with that limit (`refused`); and a 200 KB note given `edits` small
 * scattered edits, whose structs are reported (information only).
 */
async function cases() {
  const notes = await import('../e2e/lib/large-notes.ts');
  const atText = notes.proseOfText(TEXT_CHAR_CAP);
  const pastText = notes.proseOfText(TEXT_CHAR_CAP + 2_000);
  // A one-line paragraph is 5 structs and a list item 6 (A§10.11), beside a few for the note itself.
  const lines = Math.floor((STRUCT_CAP - 8) / 5);
  const items = Math.floor((STRUCT_CAP - 24) / 6);
  const deleted = 'then one-character deletions to the cap and its headroom';
  const stored = Math.floor((EARLIER_STRUCT_CAP - 8) / 5);
  return [
    { name: `text cap: ${atText.chars.toLocaleString('en-US')} characters of prose`, markdown: atText.markdown, budget: true, cap: 'text', chars: atText.chars, actions: true },
    {
      name: `structure cap: ${lines.toLocaleString('en-US')} one-line paragraphs`, markdown: notes.numberedLines(lines), budget: true, cap: 'structure', block: 'paragraph',
      actions: true, actionsMarkdown: notes.numberedLines(lines - ACTION_ROOM / 5),
    },
    { name: `structure cap: ${items.toLocaleString('en-US')} list items`, markdown: notes.flatList(items), budget: true, cap: 'structure', block: 'list item' },
    { name: 'structure cap: the largest table an import takes, grown to the cap', make: (rows) => notes.table(rows), budget: true, cap: 'structure', block: 'table row', grow: true, actions: true },
    { name: 'structure cap: mixed markdown, the most an import takes', mixed: (chars) => notes.mixedMarkdownOfText(chars).markdown, budget: true, cap: 'structure', actions: true },
    { name: `structure ceiling: ${lines.toLocaleString('en-US')} one-line paragraphs, ${deleted}`, markdown: notes.numberedLines(lines), budget: true, cap: 'ceiling', ceiling: true },
    { name: `structure ceiling: ${items.toLocaleString('en-US')} list items, ${deleted}`, markdown: notes.flatList(items), budget: true, cap: 'ceiling', ceiling: true },
    { name: `structure ceiling: the largest table an import takes, grown to the cap, ${deleted}`, make: (rows) => notes.table(rows), budget: true, cap: 'ceiling', grow: true, ceiling: true, actions: true },
    {
      name: `stored past the cap: ${stored.toLocaleString('en-US')} one-line paragraphs stored under the earlier limit, then one-character deletions to the earlier ceiling`,
      markdown: notes.numberedLines(stored), budget: true, cap: 'stored',
    },
    { name: `past the text cap: ${pastText.chars.toLocaleString('en-US')} characters of prose`, markdown: pastText.markdown, refused: 'text' },
    { name: `past the structure cap: ${(lines + 2).toLocaleString('en-US')} one-line paragraphs`, markdown: notes.numberedLines(lines + 2), refused: 'structure' },
    { name: '200k of mixed markdown', markdown: notes.mixedMarkdown(200_000) },
    { name: 'scattered edits: 100,000 on a 200k mixed note', markdown: notes.mixedMarkdown(200_000), edits: 100_000 },
  ];
}

/** The most rows `table(rows)` may have for the converter's work budget to take it, bisected in one workerd. */
async function largestTable(make, port) {
  const server = await startWorkerd(port, []);
  try {
    const fits = async (rows) => JSON.parse(await call(server.origin, '/import-fits', { method: 'POST', body: make(rows) })).fits;
    let low = 1_000;
    let high = 20_000;
    if (!(await fits(low))) throw new Error(`a table of ${low} rows does not import`);
    while (high - low > 50) {
      const mid = Math.round((low + high) / 2);
      if (await fits(mid)) low = mid;
      else high = mid;
    }
    return low;
  } finally {
    await stopWorkerd(server.child);
  }
}

/**
 * The most characters of `make(chars)` (mixed markdown) a create takes before the structure limit refuses it, to
 * MIXED_STEP_CHARS, bisected by creates in one workerd, each into a doc of its own.
 */
async function largestMixed(make, port) {
  const server = await startWorkerd(port, []);
  let doc = 0;
  try {
    const fits = async (chars) => {
      doc += 1;
      const response = await request(server.origin, `/create?lean&doc=mixed-${doc}`, { method: 'POST', body: make(chars) });
      const body = await response.text();
      if (response.ok) return true;
      if (response.status === 413 && JSON.parse(body).limit === 'structure') return false;
      throw new Error(`/create of ${chars} characters: HTTP ${response.status} ${body.slice(0, 200)}`);
    };
    let low = 500_000;
    let high = TEXT_CHAR_CAP - (TEXT_CHAR_CAP % MIXED_STEP_CHARS);
    if (!(await fits(low))) throw new Error(`${low} characters of mixed markdown do not import`);
    if (await fits(high)) return high;
    while (high - low > MIXED_STEP_CHARS) {
      const mid = low + Math.floor((high - low) / (2 * MIXED_STEP_CHARS)) * MIXED_STEP_CHARS;
      if (await fits(mid)) low = mid;
      else high = mid;
    }
    return low;
  } finally {
    await stopWorkerd(server.child);
  }
}

/** workerd's config: the bundled measurement Worker, its SQLite-backed DocDO on disk, one HTTP socket. */
function config(port, flags, storage) {
  const list = (items) => items.map((item) => JSON.stringify(item)).join(', ');
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .measured),
    (name = "disk", disk = (path = ${JSON.stringify(storage)}, writable = true)),
  ],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")],
  v8Flags = [${list(flags)}],
);

const measured :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "worker.js")],
  compatibilityDate = "2025-09-02",
  compatibilityFlags = ["nodejs_compat"],
  durableObjectNamespaces = [(className = "MeasuredDocDO", uniqueKey = "measured-docdo", enableSql = true)],
  durableObjectStorage = (localDisk = "disk"),
  bindings = [(name = "DocDO", durableObjectNamespace = (className = "MeasuredDocDO"))],
);
`;
}

const GC_LINE = /(Scavenge|Minor Mark-Compact|Mark-Compact(?: \(reduce\))?|Mark-Sweep)\S*\s+([\d.]+) \(([\d.]+)\) -> ([\d.]+) \(([\d.]+)\) MB/;

/** Each GC line of a `--trace-gc` log: its kind, heap in use before and after (MB), and whether gc() asked for it. */
export function gcEvents(log) {
  const events = [];
  for (const line of log.split('\n')) {
    const match = GC_LINE.exec(line);
    if (!match) continue;
    events.push({ kind: match[1], before: Number(match[2]), after: Number(match[4]), testing: /\btesting\b/.test(line) });
  }
  return events;
}

/** A phase's figures from its GC events: the highest heap before a GC, and the highest left after a full one. */
export function phaseFigures(events) {
  const full = events.filter((event) => event.kind !== 'Scavenge' && event.kind !== 'Minor Mark-Compact');
  return {
    highMb: events.reduce((high, event) => Math.max(high, event.before), 0),
    liveMb: full.reduce((high, event) => Math.max(high, event.after), 0),
    restMb: full.length ? full[full.length - 1].after : null,
  };
}

async function waitForServer(origin, child, logs) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`workerd exited before it served\n${logs.value.slice(-2_000)}`);
    try {
      const response = await request(origin, '/ping', {}, 2_000);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`workerd did not serve in 60 s\n${logs.value.slice(-2_000)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Refuses a port something else listens on, so a ping is never answered by another process's server. */
async function assertFree(port) {
  await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', (error) => reject(new Error(`port ${port} is taken (${error.code}); set MEASURE_MEMORY_PORT`)));
    server.listen(port, '127.0.0.1', () => server.close(resolve));
  });
}

/** A workerd serving the measurement Worker on `port`, its DocDOs stored in `storage` (a fresh directory by default). */
async function startWorkerd(port, flags, storage = null) {
  await assertFree(port);
  const dir = join(OUT, NAME);
  if (!storage) {
    storage = join(OUT, 'state', `memory-${port}`);
    rmSync(storage, { recursive: true, force: true });
    mkdirSync(storage, { recursive: true });
  }
  const file = join(dir, `workerd-${port}.capnp`);
  writeFileSync(file, config(port, flags, storage));
  // Line-buffered, so each GC line is in the log when the request that caused it answers.
  const stdbuf = spawnSync('stdbuf', ['-oL', '-eL', 'true']).status === 0;
  const [command, args] = stdbuf ? ['stdbuf', ['-oL', '-eL', WORKERD, 'serve', '--experimental', file]] : [WORKERD, ['serve', '--experimental', file]];
  const child = spawn(command, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const logs = { value: '' };
  child.stdout.on('data', (chunk) => {
    logs.value += chunk;
  });
  child.stderr.on('data', (chunk) => {
    logs.value += chunk;
  });
  const origin = `http://127.0.0.1:${port}`;
  await waitForServer(origin, child, logs);
  return { child, logs, origin };
}

async function stopWorkerd(child) {
  if (child.exitCode !== null) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 5_000))]);
}

/** When the last answer arrived and when the last `/create` went out (performance.now()), for a failure's report. */
const clock = { answered: null, created: null };

/**
 * Every HTTP request the script makes. Each asks for its connection to close after it, so none goes out on a socket an
 * earlier one left pooled: workerd's listener closes a kept-alive connection once 5 s have passed on its clock since
 * the connection's last use, and that clock stands still while JavaScript runs, so after a few seconds of work the next
 * request can meet a connection already closed (reproduced on workerd 1.20260721.1). A failed request is rethrown
 * naming its path and its cause; nothing is resent.
 */
export async function request(origin, path, init = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  if (path.startsWith('/create')) clock.created = performance.now();
  try {
    const response = await fetch(`${origin}${path}`, { ...init, headers: { ...init.headers, connection: 'close' }, signal: AbortSignal.timeout(timeoutMs) });
    clock.answered = performance.now();
    return response;
  } catch (error) {
    throw new Error(`${path}: ${error.message} (${error.cause?.code ?? error.cause?.message})`, { cause: error });
  }
}

/** The timings and workerd's exit state when a request failed: a dropped connection reads apart from a dead workerd. */
async function failureDetail(child) {
  const now = performance.now();
  const since = (at) => (at === null ? '?' : `${Math.round(now - at)} ms`);
  const exited = child.exitCode !== null || child.signalCode !== null || await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 10_000);
    child.once('close', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  const state = exited ? `workerd exited (exit ${child.exitCode}, signal ${child.signalCode})` : 'workerd still running after 10 s';
  return `${since(clock.answered)} after the previous answer, ${since(clock.created)} after /create was sent; ${state}`;
}

export async function call(origin, path, init) {
  const response = await request(origin, path, init);
  const body = await response.text();
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${body.slice(0, 200)}`);
  return body;
}

/** Waits until the log holds `count` gc() collections, so a phase's lines are all in before the next starts. */
async function settle(server, count) {
  const deadline = Date.now() + 10_000;
  while (gcEvents(server.logs.value).filter((event) => event.testing).length < count) {
    if (Date.now() > deadline) throw new Error(`the GC trace stopped at ${gcEvents(server.logs.value).filter((event) => event.testing).length} of ${count} gc() lines`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return server.logs.value.length;
}

/**
 * One note in a fresh workerd, phase by phase. Returns each phase's figures and the base heap, or where it failed:
 * under a heap cap, V8 aborts the isolate's process once a phase cannot fit.
 */
async function measureNote(markdown, port, flags, { trace = false, wake = false, grow = false, ceiling = false, stored = false, refused = null } = {}) {
  const server = await startWorkerd(port, ['--expose-gc', '--trace-gc', ...flags]);
  const doc = `memory-${port}`;
  const result = { phases: {} };
  let phase = 'start';
  if (refused) {
    // A note past a cap: the create is refused whole with that limit, and the DocDO keeps only its seed.
    try {
      const response = await request(server.origin, `/create?lean&doc=${doc}`, { method: 'POST', body: markdown });
      const body = await response.text();
      result.refused = response.status === 413 ? JSON.parse(body).limit : `HTTP ${response.status} ${body.slice(0, 200)}`;
      result.size = JSON.parse(await call(server.origin, `/size?doc=${doc}`));
    } catch (error) {
      const detail = await failureDetail(server.child);
      const fatal = /Fatal[^\n]*|out of memory[^\n]*/i.exec(server.logs.value)?.[0];
      result.failed = { phase: 'create', message: `${fatal ?? String(error.message).split('\n')[0]}; ${detail}` };
    } finally {
      await stopWorkerd(server.child);
    }
    return result;
  }
  try {
    let gcs = 0;
    // With `trace`, the DocDO collects garbage twice at each server write's and export's phase, named in order.
    const traced = async () => (trace ? JSON.parse(await call(server.origin, `/phases?on=1&doc=${doc}`)) : []);
    const collect = async () => {
      await call(server.origin, '/gc');
      gcs += 2;
      return settle(server, gcs);
    };
    await traced();
    let mark = await collect();
    result.baseMb = phaseFigures(gcEvents(server.logs.value)).restMb;
    const steps = {
      create: async () => {
        // A note stored past the cap is created under the earlier limit, then deleted from under the real ones.
        await call(server.origin, `/${stored ? 'create-stored' : 'create'}?lean&doc=${doc}`, { method: 'POST', body: markdown });
        if (grow) await call(server.origin, `/grow-table?doc=${doc}&structs=${STRUCT_CAP}`);
        if (ceiling) result.deletions = await deleteToCeiling(server.origin, doc);
        if (stored) result.deletions = await deleteToCeiling(server.origin, doc, STRUCT_DELETE_CEILING);
      },
      save: () => new Promise((resolve) => setTimeout(resolve, SAVE_WAIT_MS)),
      export: () => call(server.origin, `/export?lean&doc=${doc}`),
    };
    for (phase of PHASES) {
      await steps[phase]();
      const labels = await traced();
      gcs += 2 * labels.length;
      const end = await collect();
      const events = gcEvents(server.logs.value.slice(mark, end));
      const testing = events.filter((event) => event.testing);
      result.phases[phase] = { ...phaseFigures(events), marks: labels.map((label, i) => ({ label, mb: testing[2 * i + 1]?.after ?? null })) };
      mark = end;
    }
    if (process.env.MEASURE_MEMORY_DUMP && trace) writeFileSync(process.env.MEASURE_MEMORY_DUMP, server.logs.value);
    phase = 'state';
    // What the save after the create fed search (packages/sync/measure/doc-worker.ts records it as SearchDO receives it).
    result.fed = JSON.parse(await call(server.origin, `/fed?doc=${doc}`));
    result.stateBytes = JSON.parse(await call(server.origin, `/state-bytes?doc=${doc}`)).stateBytes;
    result.size = JSON.parse(await call(server.origin, `/size?doc=${doc}`));
    if (!trace) result.blocks = JSON.parse(await call(server.origin, `/structs?doc=${doc}`));
    if (trace) {
      // A plain Y.Doc of the note's state, held beside it: what the note's Yjs structures alone take.
      const rest = async () => {
        const end = await collect();
        const figures = phaseFigures(gcEvents(server.logs.value.slice(mark, end)));
        mark = end;
        return figures.restMb;
      };
      result.structs = JSON.parse(await call(server.origin, `/hold-copy?on=1&doc=${doc}`)).structs;
      const held = await rest();
      await call(server.origin, `/hold-copy?on=0&doc=${doc}`);
      result.copyMb = held - (await rest());
    }
  } catch (error) {
    const detail = await failureDetail(server.child);
    const fatal = /Fatal[^\n]*|out of memory[^\n]*/i.exec(server.logs.value)?.[0];
    result.failed = { phase, message: `${fatal ?? String(error.message).split('\n')[0]}; ${detail}` };
    result.logs = server.logs.value.slice(-3_000);
  } finally {
    await stopWorkerd(server.child);
  }
  if (wake && !result.failed) {
    // A fresh workerd on the same storage: the DocDO wakes and loads the saved note, as after an eviction.
    phase = 'wake';
    const again = await startWorkerd(port, ['--expose-gc', '--trace-gc', ...flags], join(OUT, 'state', `memory-${port}`));
    try {
      await call(again.origin, '/gc');
      const start = await settle(again, 2);
      await call(again.origin, `/wake?doc=${doc}`);
      await call(again.origin, '/gc');
      const end = await settle(again, 4);
      result.phases.wake = phaseFigures(gcEvents(again.logs.value.slice(start, end)));
    } catch (error) {
      result.failed = { phase, message: String(error.message).split('\n')[0] };
      result.logs = again.logs.value.slice(-3_000);
    } finally {
      await stopWorkerd(again.child);
    }
  }
  return result;
}

/** A sync update frame (y-protocols: message sync, update), as a client sends one. */
function updateFrame(update) {
  const length = [];
  for (let n = update.byteLength; ; n = Math.floor(n / 128)) {
    if (n < 128) {
      length.push(n);
      break;
    }
    length.push(128 | (n & 127));
  }
  const frame = new Uint8Array(2 + length.length + update.byteLength);
  frame.set([0, 2, ...length]);
  frame.set(update, 2 + length.length);
  return frame;
}

/** Deletions sent per frame on the way to the ceiling: each splits a run twice. */
const DELETIONS_PER_FRAME = 500;

/**
 * Takes a note at the structure cap to `ceiling` (STRUCT_CEILING; a note stored past the cap, STRUCT_DELETE_CEILING) as
 * an editor's client would (coordinator ruling 2): frames of one-character deletions from the middle of separate text
 * runs, over a real socket to the DocDO, each admitted while the note stays within the ceiling; then one more such
 * deletion, which must be refused with the structure limit. Returns how many deletions landed, the structs they left,
 * and the last frame's refusal (null if it landed).
 */
async function deleteToCeiling(origin, doc, ceiling = STRUCT_CEILING) {
  const Y = requireFromSync('yjs');
  const { CUSTOM_PREFIX } = await import('../packages/protocol/src/sync.ts');
  const mirror = new Y.Doc();
  const state = await request(origin, `/state?doc=${doc}`);
  if (!state.ok) throw new Error(`/state: HTTP ${state.status}`);
  Y.applyUpdate(mirror, new Uint8Array(await state.arrayBuffer()));
  const root = mirror.get('root', Y.XmlText);
  const inBody = (type) => {
    for (let at = type; at; at = at._item?.parent ?? null) if (at === root) return true;
    return false;
  };
  const runs = [];
  for (const structs of mirror.store.clients.values()) {
    for (const struct of structs) {
      if (struct instanceof Y.Item && !struct.deleted && struct.content instanceof Y.ContentString && struct.length >= 3 && inBody(struct.parent)) runs.push(struct);
    }
  }
  const updates = [];
  mirror.on('update', (update) => updates.push(update));
  /** One update of `count` deletions, each the middle character of a run not yet cut. */
  const deletions = (count) => {
    mirror.transact(() => {
      for (let i = 0; i < count; i += 1) {
        const run = runs.pop();
        if (!run) throw new Error('the note has too few text runs to delete from');
        const parent = run.parent;
        let offset = 0;
        for (let item = parent._start; item && item !== run; item = item.right) if (!item.deleted && item.countable) offset += item.length;
        parent.delete(offset + Math.floor(run.length / 2), 1);
      }
    });
    return updates.pop();
  };
  const size = async () => JSON.parse(await call(origin, `/size?doc=${doc}`)).structs;
  let refused = null;
  let closed = null;
  /** The socket, retried: an upgrade that reaches the DocDO while its debounced save runs can fail. */
  const open = async (tries = 5) => {
    for (let attempt = 1; ; attempt += 1) {
      const socket = new WebSocket(`${origin.replace(/^http/, 'ws')}/parties/doc-d-o/${doc}?_pk=deleter-${attempt}&principal=deleter`);
      socket.binaryType = 'arraybuffer';
      const opened = await new Promise((resolve) => {
        socket.addEventListener('open', () => resolve(true), { once: true });
        socket.addEventListener('error', () => resolve(false), { once: true });
      });
      if (opened) return socket;
      if (attempt >= tries) throw new Error(`the deleting socket failed to open ${tries} times`);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  };
  const ws = await open();
  ws.addEventListener('message', (event) => {
    if (typeof event.data !== 'string' || !event.data.startsWith(CUSTOM_PREFIX)) return;
    const message = JSON.parse(event.data.slice(CUSTOM_PREFIX.length));
    if (message.t === 'write-refused') refused = message.limit ?? message.reason;
  });
  ws.addEventListener('close', (event) => {
    closed = event.code;
  });
  /** Sends `count` deletions; resolves with the structs after them once they land, or null once they are refused. */
  const send = async (count) => {
    const before = await size();
    ws.send(updateFrame(deletions(count)));
    const deadline = Date.now() + 60_000;
    for (;;) {
      if (refused !== null || closed !== null) return null;
      const now = await size();
      if (now !== before) return now;
      if (Date.now() > deadline) throw new Error(`a frame of ${count} deletions neither landed nor was refused in 60 s`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  try {
    let structs = await size();
    let landed = 0;
    while (ceiling - structs >= 2) {
      const count = Math.min(DELETIONS_PER_FRAME, Math.floor((ceiling - structs) / 2));
      const after = await send(count);
      if (after === null) return { landed, structs, refused: `${refused ?? `closed ${closed}`} within the headroom` };
      landed += count;
      structs = after;
    }
    // One more, past the ceiling: refused whole, the note keeping its structs.
    const last = await send(1);
    return { landed, structs: await size(), refused: last === null ? refused : null };
  } finally {
    ws.close();
    mirror.destroy();
  }
}

/**
 * The bisection's resolution, in MB of `--max-heap-size`: 1 MB, the flag's own unit. At 2 MB a need of 86 MB that
 * failed at 85 was reported as 87, over a budget of 86.4.
 */
const NEED_STEP_MB = 1;
const NEED_CEILING_MB = 1024;
const NEED_DOC = 'needs';

/**
 * The smallest heap cap (MB, to NEED_STEP_MB) under which `fits(cap)` holds, searching from `low` (halved until it
 * fails) and `high` (doubled until it holds). Null past NEED_CEILING_MB.
 */
export async function smallestCap(fits, low, high) {
  low = Math.max(1, Math.floor(low));
  high = Math.max(low + NEED_STEP_MB, Math.ceil(high));
  while (await fits(low)) {
    if (low <= NEED_STEP_MB) return low;
    high = low;
    low = Math.floor(low / 2);
  }
  while (!(await fits(high))) {
    if (high >= NEED_CEILING_MB) return null;
    low = high;
    high = Math.min(NEED_CEILING_MB, high * 2);
  }
  while (high - low > NEED_STEP_MB) {
    const mid = Math.round((low + high) / 2);
    if (await fits(mid)) high = mid;
    else low = mid;
  }
  return high;
}

/** How many fresh runs in a row a cap must fit. */
export const NEED_RUNS = 3;

/**
 * smallestCap, then confirmed: V8's verdict near the limit varies from run to run (its give-up heuristics are timed),
 * so the cap found must fit NEED_RUNS runs of NEED_RUNS (the bisection's own probe is the first), or the next one up
 * is tried from scratch. Null past NEED_CEILING_MB.
 */
export async function reliableCap(fits, low, high) {
  let cap = await smallestCap(fits, low, high);
  let fitted = 1;
  while (cap !== null) {
    let ok = true;
    for (; ok && fitted < NEED_RUNS; fitted += 1) ok = await fits(cap);
    if (ok) return cap;
    cap += NEED_STEP_MB;
    fitted = 0;
    if (cap > NEED_CEILING_MB) return null;
  }
  return null;
}

/** Runs `request` against a workerd capped at `cap` MB; whether it answered (V8 aborts the process past the cap). */
const OUT_OF_HEAP = /heap limit|out of memory/i;

/** The signals a process aborting on its heap dies by. */
const CRASH_SIGNALS = new Set(['SIGABRT', 'SIGTRAP', 'SIGILL', 'SIGSEGV', 'SIGBUS']);

async function fitsUnder(cap, port, storage, request) {
  let server;
  try {
    server = await startWorkerd(port, [`--max-heap-size=${cap}`], storage);
  } catch (error) {
    // Too small a heap for the Worker itself (it may die before its heap message reaches the log); anything else is
    // not an answer.
    if (OUT_OF_HEAP.test(error.message) || /exited before it served/.test(error.message)) return false;
    throw error;
  }
  try {
    await request(server.origin);
    return server.child.exitCode === null;
  } catch (error) {
    // Only V8 giving up on the heap counts as not fitting: it aborts the process, so wait for the exit and its message.
    const exited = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(server.child.exitCode !== null || server.child.signalCode !== null), 10_000);
      server.child.once('close', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (exited && OUT_OF_HEAP.test(server.logs.value)) return false;
    // V8 near its cap sometimes dies by a signal before its fatal message reaches the log; a crash that is not the cap
    // recurs at every cap, so the search runs up to its ceiling and the need reads unknown.
    const { exitCode, signalCode } = server.child;
    if (exited && (CRASH_SIGNALS.has(signalCode) || exitCode >= 128)) {
      console.error(`measure-memory:   under ${cap} MB workerd died (${signalCode ?? `exit ${exitCode}`}) with no heap message; counted as not fitting`);
      return false;
    }
    throw new Error(`under ${cap} MB the request failed without running out of heap (exit ${exitCode}, signal ${signalCode}): ${error.message}\n${server.logs.value.slice(-1_000)}`, { cause: error });
  } finally {
    await stopWorkerd(server.child);
  }
}

/**
 * The heap each phase needs (the smallest `--max-heap-size` it completes under, in MB), bisected in fresh workerds:
 * the create from empty storage (a grown table's: the import alone); the wake (a DocDO loading the saved note), the
 * save (wake, one small write, then the save of the whole note) and the export (wake, then export) from a copy of the
 * storage an uncapped workerd left once the note was created and saved. `guess` gives each search's
 * starting bounds.
 */
async function measureNeeds(markdown, port, guess, { grow = false, ceiling = false, stored = false } = {}) {
  const storage = (name) => join(OUT, 'state', `needs-${port}-${name}`);
  const fresh = (name) => {
    rmSync(storage(name), { recursive: true, force: true });
    mkdirSync(storage(name), { recursive: true });
    return storage(name);
  };
  const create = (origin) => call(origin, `/${stored ? 'create-stored' : 'create'}?lean&doc=${NEED_DOC}`, { method: 'POST', body: markdown });
  // The note, created and saved, for the wake and export searches to copy.
  const saved = fresh('saved');
  const writer = await startWorkerd(port, [], saved);
  try {
    await create(writer.origin);
    if (grow) await call(writer.origin, `/grow-table?doc=${NEED_DOC}&structs=${STRUCT_CAP}`);
    if (ceiling || stored) {
      const deletions = await deleteToCeiling(writer.origin, NEED_DOC, stored ? STRUCT_DELETE_CEILING : STRUCT_CEILING);
      if (deletions.refused !== 'structure') throw new Error(`the deletions to the ceiling ended ${JSON.stringify(deletions)}`);
    }
    // A save in the request, so the note is compacted and fed before workerd stops; then the debounced one it causes.
    await call(writer.origin, `/save?doc=${NEED_DOC}`);
    await new Promise((resolve) => setTimeout(resolve, SAVE_WAIT_MS));
  } finally {
    await stopWorkerd(writer.child);
  }
  const fromSaved = () => {
    const copy = fresh('probe');
    cpSync(saved, copy, { recursive: true });
    return copy;
  };
  // Each probe is logged, so a run cut short still shows how far each search got.
  const logged = (phase, fits) => async (cap) => {
    const started = Date.now();
    const ok = await fits(cap);
    console.error(`measure-memory:   ${phase} under ${cap} MB: ${ok ? 'fits' : 'fails'} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    return ok;
  };
  const needs = {};
  // A grown table's create is the import of the table; the rows added after it are edits. A note stored past the cap
  // was created by an earlier build: only what it still does is measured.
  if (!stored) needs.create = await reliableCap(logged('create', (cap) => fitsUnder(cap, port, fresh('probe'), create)), guess.low, guess.create);
  needs.wake = await reliableCap(logged('wake', (cap) => fitsUnder(cap, port, fromSaved(), (origin) => call(origin, `/wake?doc=${NEED_DOC}`))), guess.low, guess.wake);
  needs.save = await reliableCap(logged('save', (cap) => fitsUnder(cap, port, fromSaved(), (origin) => call(origin, `/save?doc=${NEED_DOC}`))), guess.low, guess.save);
  needs.export = await reliableCap(logged('export', (cap) => fitsUnder(cap, port, fromSaved(), (origin) => call(origin, `/export?lean&doc=${NEED_DOC}`))), guess.low, guess.export);
  rmSync(storage('saved'), { recursive: true, force: true });
  rmSync(storage('probe'), { recursive: true, force: true });
  return needs;
}

/** Structs left under the cap in a note built for the actions, so the setup's push and suggestion are admitted. */
export const ACTION_ROOM = 500;
/** The actions measured on a note at the cap (T9.65): each needs its heap bisected like a phase, up to the isolate. */
export const ACTIONS = ['preview', 'accept', 'version', 'restore', 'push'];
/** When the actions' measurement stops starting runs, so the report still prints inside the job's time. */
const ACTIONS_DEADLINE = Date.now() + Number(process.env.MEASURE_MEMORY_MINUTES ?? 21) * 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `text` with one lowercase letter changed, in the `back`-th line from its end that holds one (and matches `only`). */
export function editLine(text, back, only = null) {
  const lines = text.split('\n');
  let seen = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const at = lines[i].search(/[a-z](?=[^a-z]*$)/);
    if (at < 0 || (only && !only.test(lines[i]))) continue;
    if (seen++ < back) continue;
    lines[i] = `${lines[i].slice(0, at)}${lines[i][at] === 'x' ? 'y' : 'x'}${lines[i].slice(at + 1)}`;
    return lines.join('\n');
  }
  throw new Error(`the note has no line ${back} from its end to edit`);
}

/** A line of prose and nothing else, the only lines a one-character edit lands in where a note also holds markup. */
const PLAIN_LINE = /^[A-Z][a-z ]+\.$/;

/**
 * One action against a fresh workerd on `storage`, under a heap cap of `cap` MB (null: none). Returns whether it was
 * answered and what it answered (the method's verdict); when it was not, whether workerd ran out of heap.
 */
async function attemptAction(port, storage, cap, run) {
  const out = { cap, completed: false };
  let server;
  try {
    server = await startWorkerd(port, cap === null ? [] : [`--max-heap-size=${cap}`], storage);
  } catch (error) {
    out.error = `workerd did not serve: ${String(error.message).split('\n')[0]}`;
    out.outOfHeap = OUT_OF_HEAP.test(error.message) || /exited before it served/.test(error.message);
    return out;
  }
  const started = Date.now();
  try {
    const body = await run(server.origin);
    out.ms = Date.now() - started;
    out.completed = server.child.exitCode === null;
    try {
      out.verdict = JSON.parse(body);
    } catch {
      out.verdict = body.slice(0, 200);
    }
  } catch (error) {
    out.ms = Date.now() - started;
    out.error = String(error.message).split('\n')[0];
    const exited = /: HTTP \d/.test(error.message) ? false : await new Promise((resolve) => {
      if (server.child.exitCode !== null || server.child.signalCode !== null) return resolve(true);
      const timer = setTimeout(() => resolve(server.child.exitCode !== null || server.child.signalCode !== null), 10_000);
      server.child.once('close', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    out.outOfHeap = exited && (OUT_OF_HEAP.test(server.logs.value) || CRASH_SIGNALS.has(server.child.signalCode) || server.child.exitCode >= 128);
    if (!out.outOfHeap) out.tail = server.logs.value.slice(-1_500);
  } finally {
    await stopWorkerd(server.child);
  }
  return out;
}

/** What the note in `storage` holds, read by a fresh workerd with no heap cap (the measurement Worker's Fingerprint). */
async function fingerprintOf(port, storage) {
  let server;
  try {
    server = await startWorkerd(port, [], storage);
    return JSON.parse(await call(server.origin, `/w/fingerprint?doc=${NEED_DOC}`));
  } catch (error) {
    return { error: String(error.message).split('\n')[0] };
  } finally {
    if (server) await stopWorkerd(server.child);
  }
}

/**
 * What an action that did not complete left of the note: whether its body (structs, characters, export), versions and
 * suggestion records read as before the action or as after a completed one. Anything else is a note left changed.
 */
export function leftBy(now, before, after) {
  if (!now || now.error) return `unreadable (${now?.error ?? 'no answer'})`;
  const same = (other) => Boolean(other) && ['structs', 'chars', 'export', 'versions', 'records'].every((key) => JSON.stringify(now[key]) === JSON.stringify(other[key]));
  return same(before) ? 'as before' : same(after) ? 'as after it' : 'NEITHER';
}

/**
 * The actions on a note at the cap or the ceiling, each through the DocDO's own method (T9.65). The note is built and
 * saved by a workerd with no heap cap, ACTION_ROOM structs under the cap, with what the actions need beside it: a named
 * version, one landed push after it, a pull (the push base) and, on a second copy, a suggestion pushed with `suggest` and
 * previewed, left until the idle check has run; a note at the ceiling is then taken there by deletions. Each action
 * then runs in fresh workerds on copies of that storage: once with no cap (its verdict and the note after it), then
 * under bisected caps up to the isolate's ISOLATE_LIMIT_MB (its need, NEED_RUNS of NEED_RUNS; over it, null). After
 * every run that does not complete, the storage it ran on is read back: it must hold the note as before or as after.
 */
async function measureActions(note, port, wanted) {
  const { name, markdown, grow = false, ceiling = false } = note;
  const plainOnly = note.mixed ? PLAIN_LINE : null;
  const doc = NEED_DOC;
  const storage = (kind) => join(OUT, 'state', `actions-${port}-${kind}`);
  const fresh = (kind) => {
    rmSync(storage(kind), { recursive: true, force: true });
    mkdirSync(storage(kind), { recursive: true });
    return storage(kind);
  };
  const copyOf = (kind) => {
    const copy = fresh('probe');
    cpSync(storage(kind), copy, { recursive: true });
    return copy;
  };
  const json = async (origin, path, init) => JSON.parse(await call(origin, path, init));
  const say = (text) => console.error(`measure-memory:   ${text}`);
  /** Waits for the note's pending alarm (the suggestions' idle check) to run, so no probe wakes into it. */
  const quiet = async (origin) => {
    const deadline = Date.now() + 90_000;
    for (;;) {
      const { alarm } = await json(origin, `/w/alarm?doc=${doc}`);
      if (alarm === null) return 'none pending';
      if (alarm > deadline) return 'one pending later, left';
      if (Date.now() > deadline) return 'one still pending after 90 s';
      await sleep(2_000);
    }
  };
  const result = { name, ceiling, setup: {}, before: {}, actions: [] };
  const { setup } = result;
  let base;
  let restoreBase;
  const writer = await startWorkerd(port, [], fresh('plain'));
  try {
    await call(writer.origin, `/create?lean&doc=${doc}`, { method: 'POST', body: markdown });
    if (grow) setup.grown = (await json(writer.origin, `/grow-table?doc=${doc}&structs=${STRUCT_CAP - ACTION_ROOM}`)).structs;
    await call(writer.origin, `/w/settle?doc=${doc}`);
    setup.version = await json(writer.origin, `/w/version?doc=${doc}&name=measured`);
    const first = await json(writer.origin, `/w/pull?doc=${doc}`);
    setup.landed = await json(writer.origin, `/w/push?doc=${doc}&hash=${first.hash}`, { method: 'POST', body: editLine(first.markdown, 0, plainOnly) });
    base = await json(writer.origin, `/w/pull?doc=${doc}`);
    await call(writer.origin, `/w/settle?doc=${doc}`);
    await sleep(SAVE_WAIT_MS);
    setup.alarm = await quiet(writer.origin);
    restoreBase = await json(writer.origin, `/w/restore-base?doc=${doc}`);
  } finally {
    await stopWorkerd(writer.child);
  }
  const suggesting = ['preview', 'accept'].some((action) => wanted(action));
  if (suggesting) {
    cpSync(storage('plain'), fresh('suggested'), { recursive: true });
    const suggester = await startWorkerd(port, [], storage('suggested'));
    try {
      setup.suggestion = await json(suggester.origin, `/w/push?doc=${doc}&hash=${base.hash}&suggest&who=measure-s1`, { method: 'POST', body: editLine(base.markdown, 2, plainOnly) });
      if (setup.suggestion.suggestionId) setup.preview = await json(suggester.origin, `/w/preview?doc=${doc}&id=${setup.suggestion.suggestionId}`);
      await call(suggester.origin, `/w/settle?doc=${doc}`);
      await sleep(SAVE_WAIT_MS);
      setup.suggestedAlarm = await quiet(suggester.origin);
    } finally {
      await stopWorkerd(suggester.child);
    }
  }
  if (ceiling) {
    // The ceiling is reached last, by deletions as an editor makes them, on each copy the actions run on.
    for (const kind of suggesting ? ['plain', 'suggested'] : ['plain']) {
      const server = await startWorkerd(port, [], storage(kind));
      try {
        setup[`deletions ${kind}`] = await deleteToCeiling(server.origin, doc);
        await call(server.origin, `/w/settle?doc=${doc}`);
        await sleep(SAVE_WAIT_MS);
      } finally {
        await stopWorkerd(server.child);
      }
    }
  }
  say(`built: ${JSON.stringify(setup).slice(0, 1_500)}`);
  result.before.plain = await fingerprintOf(port, copyOf('plain'));
  if (suggesting) result.before.suggested = await fingerprintOf(port, copyOf('suggested'));
  say(`before: ${JSON.stringify(result.before).slice(0, 800)}`);
  const s1 = setup.suggestion?.suggestionId;
  const versionId = setup.version?.version?.id;
  const get = (path) => (origin) => call(origin, path);
  const runs = {
    push: { on: 'plain', run: (origin) => call(origin, `/w/push?doc=${doc}&hash=${base.hash}`, { method: 'POST', body: editLine(base.markdown, 6, plainOnly) }) },
    version: { on: 'plain', run: get(`/w/version?doc=${doc}&name=probe&who=measure-v`) },
    restore: { on: 'plain', run: (origin) => call(origin, `/w/restore?doc=${doc}&id=${versionId}`, { method: 'POST', body: JSON.stringify(restoreBase) }), needs: versionId },
    preview: { on: 'suggested', run: get(`/w/preview?doc=${doc}&id=${s1}`), needs: s1 },
    accept: { on: 'suggested', run: get(`/w/accept?doc=${doc}&id=${s1}&hash=${encodeURIComponent(setup.preview?.hash ?? '')}&digest=${encodeURIComponent(setup.preview?.digest ?? '')}`), needs: s1 },
  };
  for (const action of ACTIONS.filter(wanted)) {
    const { on, run, ...rest } = runs[action];
    const entry = { name: action, left: [] };
    result.actions.push(entry);
    try {
      if ('needs' in rest && !rest.needs) throw new Error('the setup did not leave what it runs on');
      const before = result.before[on];
      const uncapped = await attemptAction(port, copyOf(on), null, run);
      say(`[${action}] with no heap cap: ${uncapped.completed ? `answered ${JSON.stringify(uncapped.verdict).slice(0, 300)} in ${uncapped.ms} ms` : `did not complete: ${uncapped.error}`}`);
      if (!uncapped.completed) throw new Error(`with no heap cap it did not complete: ${uncapped.error}${uncapped.tail ? `\n${uncapped.tail}` : ''}`);
      entry.verdict = uncapped.verdict;
      entry.ms = uncapped.ms;
      const after = await fingerprintOf(port, storage('probe'));
      entry.after = after;
      entry.need = await reliableCap(async (cap) => {
        if (cap > ISOLATE_LIMIT_MB) return false;
        if (Date.now() > ACTIONS_DEADLINE) throw new Error(`out of time at ${cap} MB`);
        const probe = await attemptAction(port, copyOf(on), cap, run);
        say(`[${action}] under ${cap} MB: ${probe.completed ? 'fits' : probe.outOfHeap ? 'out of heap' : `failed: ${probe.error}`}`);
        if (!probe.completed && !probe.outOfHeap) throw new Error(`under ${cap} MB it failed without running out of heap: ${probe.error}${probe.tail ? `\n${probe.tail}` : ''}`);
        if (!probe.completed) {
          const left = leftBy(await fingerprintOf(port, storage('probe')), before, after);
          entry.left.push({ cap, left });
        }
        return probe.completed;
      }, (before?.structs ?? 0) / 1_000 + 20, HEAP_BUDGET_MB);
      say(`[${action}] needs ${entry.need === null ? `over ${ISOLATE_LIMIT_MB}` : entry.need} MB`);
    } catch (error) {
      entry.error = String(error.message).split('\n')[0];
      console.error(`measure-memory:  ${action} was not measured: ${error.message}`);
    }
  }
  for (const kind of ['plain', 'suggested', 'probe']) rmSync(storage(kind), { recursive: true, force: true });
  return result;
}

/**
 * Every way the actions measured miss a budget (empty when they meet them): each action's need, held to PHASE_LIMIT_MB
 * on a note at the cap and HEAP_BUDGET_MB at the ceiling, and over the isolate's ISOLATE_LIMIT_MB not found at all; on
 * a note at the cap each must also have been admitted; and a run that did not complete must leave the note as it was,
 * or as the action leaves it.
 */
export function actionProblems(results) {
  const problems = [];
  for (const result of results) {
    const limit = result.ceiling ? HEAP_BUDGET_MB : PHASE_LIMIT_MB;
    for (const entry of result.actions) {
      const label = `${result.name}: the ${entry.name}`;
      if (entry.error) {
        problems.push(`${label} was not measured (${entry.error})`);
        continue;
      }
      if (!result.ceiling && entry.verdict?.ok !== true) problems.push(`${label} was not admitted (${JSON.stringify(entry.verdict).slice(0, 200)})`);
      if (entry.need === null) problems.push(`${label} needs over ${ISOLATE_LIMIT_MB} MB`);
      else if (typeof entry.need !== 'number') problems.push(`${label}'s need is unknown`);
      else if (entry.need > limit) problems.push(`${label} needs ${entry.need} MB, over ${limit.toFixed(1)} MB`);
      for (const { cap, left } of entry.left ?? []) if (left !== 'as before' && left !== 'as after it') problems.push(`${label} under ${cap} MB left the note ${left}`);
    }
  }
  return problems;
}

/** The actions' report: one row an action. */
function actionsReport(results) {
  const lines = [
    '### Actions on a note at the cap (T9.65)',
    '',
    `Each action runs through the DocDO's own method in a fresh workerd on a copy of the saved note's storage. Need: the smallest \`--max-heap-size\` (to ${NEED_STEP_MB} MB) it completes under in ${NEED_RUNS} of ${NEED_RUNS}, the wake included, searched up to the isolate's ${ISOLATE_LIMIT_MB} MB. Held to ${PHASE_LIMIT_MB.toFixed(1)} MB at the cap and ${HEAP_BUDGET_MB} MB at the ceiling. A run that did not complete must leave the note as before or as after the action.`,
    '',
    '| Note | Structs | Action | Answer with no cap | Need | Runs that did not complete |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const result of results) {
    for (const entry of result.actions) {
      const need = entry.error ? `not measured: ${entry.error}` : entry.need === null ? `over ${ISOLATE_LIMIT_MB} MB` : `${entry.need} MB`;
      const left = (entry.left ?? []).map(({ cap, left }) => `${cap} MB: ${left}`).join('; ') || 'none';
      lines.push(`| ${result.name} | ${result.before.plain?.structs?.toLocaleString('en-US') ?? '?'} | ${entry.name} | \`${(JSON.stringify(entry.verdict) ?? 'none').slice(0, 120)}\` | ${need} | ${left} |`);
    }
  }
  return lines.join('\n');
}

/** The state bytes a note's text and structs may encode to, as STATE_CAP_BYTES is derived (A§5.1): SP2 for the lean layout. */
export const stateAllowance = ({ chars, structs }) => chars * 3 + structs * STATE_BYTES_PER_STRUCT;

/** A budgeted note's limits per phase and at rest: the budgets less their margin, or the budgets at the ceiling. */
const limitsFor = (n) => (n.cap === 'ceiling' || n.cap === 'stored' ? [HEAP_BUDGET_MB, REST_BUDGET_MB] : [PHASE_LIMIT_MB, REST_LIMIT_MB]);

/**
 * Every way the measured notes miss a budget (empty when they meet them). The note at rest is the untraced run's: the
 * traced run's gc() calls inside a phase keep that phase's garbage from later gc() calls.
 */
export function memoryProblems(notes) {
  const problems = [];
  for (const n of notes) {
    for (const [run, result] of [['untraced', n.plain], ['traced', n.measured]]) {
      if (result?.failed) problems.push(`${n.name}: the ${run} run failed (${result.failed.phase}: ${result.failed.message})`);
    }
    if (n.refused) {
      if (n.plain?.refused !== n.refused) problems.push(`${n.name}: the create was not refused with the ${n.refused} limit (${n.plain?.refused ?? 'admitted'})`);
      continue;
    }
    const bound = n.block ? STRUCT_BOUNDS[n.block] : undefined;
    if (bound !== undefined) {
      const median = n.plain?.blocks?.median;
      if (typeof median !== 'number') problems.push(`${n.name}: its structs per block are unknown`);
      else if (median > bound) problems.push(`${n.name}: a ${n.block} costs ${median} structs, over ${bound}`);
    }
    const size = n.plain?.size;
    const ceiling = n.cap === 'ceiling';
    const stored = n.cap === 'stored';
    if (n.cap) {
      const [value, cap] = n.cap === 'text' ? [size?.chars, TEXT_CHAR_CAP] : [size?.structs, stored ? STRUCT_DELETE_CEILING : ceiling ? STRUCT_CEILING : STRUCT_CAP];
      const at = stored ? 'earlier ceiling' : ceiling ? 'ceiling' : 'cap';
      if (typeof value !== 'number') problems.push(`${n.name}: its size is unknown`);
      else if (value > cap || value < cap * AT_CAP) problems.push(`${n.name}: it holds ${value} ${n.cap === 'text' ? 'characters' : 'structs'}, not at the ${at} of ${cap}`);
      if (n.cap === 'text' && typeof size?.chars === 'number' && n.chars !== undefined && size.chars !== n.chars) {
        problems.push(`${n.name}: it holds ${size.chars} characters where its markdown counts ${n.chars}`);
      }
    }
    if (ceiling) {
      const deletions = n.plain?.deletions;
      if (!(deletions?.landed > 0)) problems.push(`${n.name}: no deletion landed in the headroom`);
      if (deletions?.refused !== 'structure') problems.push(`${n.name}: the deletion past the ceiling was not refused with the structure limit (${deletions?.refused ?? 'admitted'})`);
    }
    if (stored) {
      // Its deletions land past where a note within the cap stops, up to the earlier ceiling, and the next is refused.
      const deletions = n.plain?.deletions;
      if (!(deletions?.landed > 0 && deletions.structs > STRUCT_CEILING)) problems.push(`${n.name}: no deletion landed past the cap and its headroom (${STRUCT_CEILING})`);
      if (deletions?.refused !== 'structure') problems.push(`${n.name}: the deletion past the earlier ceiling was not refused with the structure limit (${deletions?.refused ?? 'admitted'})`);
    }
    const state = n.plain?.stateBytes;
    if (size && typeof state === 'number' && state > stateAllowance(size)) {
      problems.push(`${n.name}: its state is ${state} bytes, over the ${stateAllowance(size)} its text and structs allow`);
    }
    if (!n.budget) continue;
    // Without an entry, the save left out the export and the feed a production save runs.
    if (!(n.plain?.fed?.bodyChars > 0)) problems.push(`${n.name}: its save fed search no entry of the note`);
    const [phaseLimit, restLimit] = limitsFor(n);
    const rest = n.plain?.phases?.save?.restMb;
    if (typeof rest !== 'number') problems.push(`${n.name}: the note at rest is unknown`);
    else if (rest > restLimit) problems.push(`${n.name}: at rest it takes ${rest} MB, over ${restLimit.toFixed(1)} MB`);
    if (!n.needs) continue;
    for (const phase of stored ? ['wake', 'save', 'export'] : ['create', 'wake', 'save', 'export']) {
      const need = n.needs[phase];
      if (typeof need !== 'number') problems.push(`${n.name}: the ${phase}'s need is unknown`);
      else if (need > phaseLimit) problems.push(`${n.name}: the ${phase} needs ${need} MB, over ${phaseLimit.toFixed(1)} MB`);
    }
  }
  return problems;
}

/** A 200 KB note given small scattered edits: its structs every `every` edits, in a fresh workerd. */
async function measureEdits(markdown, port, edits, every = 10_000) {
  const server = await startWorkerd(port, []);
  const doc = `edits-${port}`;
  try {
    await call(server.origin, `/create?lean&doc=${doc}`, { method: 'POST', body: markdown });
    const start = JSON.parse(await call(server.origin, `/size?doc=${doc}`));
    const counts = JSON.parse(await call(server.origin, `/scatter?doc=${doc}&edits=${edits}&every=${every}`));
    return { start, counts, every };
  } finally {
    await stopWorkerd(server.child);
  }
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  await bundle(NAME, join(REPO, 'packages/sync/measure/doc-worker.ts'));
  const notes = [];
  const edited = [];
  let port = Number(process.env.MEASURE_MEMORY_PORT ?? 9910);
  // MEASURE_MEMORY_CASES (a regular expression) measures only the notes it matches; `<notes> @ <actions>` measures the
  // actions (ACTIONS) the second matches on the notes that have them, instead of the phases.
  const [casesPattern, actionsPattern] = (process.env.MEASURE_MEMORY_CASES ?? '').split(' @ ');
  const only = casesPattern ? new RegExp(casesPattern) : null;
  const acting = actionsPattern ? new RegExp(actionsPattern) : null;
  const acted = [];
  // MEASURE_MEMORY_NEEDS=0 skips the per-phase heap-cap bisection.
  const bisect = process.env.MEASURE_MEMORY_NEEDS !== '0';
  for (const note of (await cases()).filter(({ name }) => !only || only.test(name))) {
    const { name, budget = false, block = null, grow = false, ceiling = false, refused = null, edits } = note;
    const stored = note.cap === 'stored';
    if (edits) {
      const figures = await measureEdits(note.markdown, port, edits);
      port += 1;
      edited.push({ name, ...figures });
      console.error(`measure-memory: ${name} done: ${JSON.stringify(figures)}`);
      continue;
    }
    if (note.make) {
      const largest = await largestTable(note.make, port);
      port += 1;
      // 60% of the cap imported, so 40% of the grown table's structs are appended edits.
      note.rows = Math.min(largest, Math.floor((STRUCT_CAP * 0.6) / 16));
      note.markdown = note.make(note.rows);
      console.error(`measure-memory: the largest table an import takes has ${largest} rows; ${note.rows} are imported`);
    }
    if (note.mixed) {
      note.importChars = await largestMixed(note.mixed, port);
      port += 1;
      note.markdown = note.mixed(note.importChars);
      console.error(`measure-memory: the most mixed markdown an import takes is ${note.importChars} characters`);
    }
    if (acting) {
      if (!note.actions) continue;
      console.error(`measure-memory: ${name}`);
      acted.push(await measureActions({ ...note, markdown: note.actionsMarkdown ?? note.markdown }, port, (action) => acting.test(action)));
      port += 1;
      continue;
    }
    const { markdown } = note;
    // Untraced first: its figures (the note at rest among them) bound the bisection's searches.
    const plain = await measureNote(markdown, port, [], { wake: true, grow, ceiling, stored, refused });
    const measured = refused ? { phases: {} } : await measureNote(markdown, port + 1, (process.env.MEASURE_MEMORY_V8_FLAGS ?? '').split(' ').filter(Boolean), { trace: true, grow, ceiling, stored });
    const rest = plain.phases.save?.restMb ?? measured.phases.save?.restMb ?? 8;
    const high = (phase) => Math.max(plain.phases[phase]?.highMb ?? 0, measured.phases[phase]?.liveMb ?? 0, rest) + 8;
    // Every phase so far has needed more than 1.2x the note at rest, which bounds each search from below.
    const needs = bisect && budget && !plain.failed
      ? await measureNeeds(markdown, port + 2, { low: rest * 1.15, create: high('create'), wake: rest * 1.4, save: Math.max(high('save'), high('export')), export: high('export') }, { grow, ceiling, stored })
      : null;
    port += 3;
    notes.push({ ...note, make: undefined, mixed: undefined, markdown: undefined, budget, block, markdownBytes: Buffer.byteLength(markdown), measured, plain, needs });
    const at = (run, phase) => `${run.phases[phase]?.highMb ?? '?'}/${run.phases[phase]?.liveMb ?? '?'}`;
    console.error(`measure-memory: ${name} done: ${refused ? `refused ${plain.refused}` : `at rest ${rest} MB; untraced high/live create ${at(plain, 'create')}, export ${at(plain, 'export')}, wake ${at(plain, 'wake')}`}; size ${JSON.stringify(plain.size)}; deletions ${JSON.stringify(plain.deletions ?? null)}; needs ${JSON.stringify(needs)}`);
  }
  if (acting) {
    const report = actionsReport(acted);
    console.log(report);
    console.log(`measure-memory: actions JSON ${JSON.stringify(acted)}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
    const problems = acted.length ? actionProblems(acted) : ['no note with actions matched'];
    if (problems.length > 0) {
      console.error(`measure-memory: ${problems.join('; ')}`);
      process.exitCode = 1;
    }
    return;
  }
  const mb = (value) => (typeof value === 'number' ? `${value.toFixed(1)} MB` : '?');
  const figures = (phase) => (phase ? `${mb(phase.highMb)} / ${mb(phase.liveMb)}` : '');
  const within = (need, limit) => (typeof need === 'number' ? `${need} MB${limit === null ? '' : need <= limit ? '' : `, OVER ${limit.toFixed(1)}`}` : '–');
  const perBlock = ({ block, plain: p }) => {
    const b = p.blocks;
    if (!b) return '?';
    const bound = block ? STRUCT_BOUNDS[block] : undefined;
    const verdict = bound === undefined ? '' : b.median <= bound ? `, within ${bound}` : `, OVER ${bound}`;
    return `${b.median} (mean ${b.mean.toFixed(2)} of ${b.blocks} blocks${verdict})`;
  };
  const sized = ({ plain: p }) => (p.size ? `${p.size.chars.toLocaleString('en-US')} / ${p.size.structs.toLocaleString('en-US')}` : '?');
  const kept = notes.filter((n) => !n.refused);
  const lines = [
    '### DocDO memory in workerd (T3.B31c)',
    '',
    `Notes at the caps (${TEXT_CHAR_CAP.toLocaleString('en-US')} characters of text; ${STRUCT_CAP.toLocaleString('en-US')} structs) in each shape. Isolate JS heap from V8's GC trace, untraced run: per phase, the highest in use before a GC / the highest left after a full GC. The isolate limit is ${ISOLATE_LIMIT_MB} MB. Array buffers (the stored state) are outside these figures.`,
    '',
    'Structs per block: the median block\'s Yjs structs (a list\'s blocks are its items, a table\'s its rows), held to its kind\'s bound (T3.B31b).',
    '',
    '| Note | Markdown | Characters / structs | State | Structs per block | Base | Create | Save | Export | At rest | Wake | Woken at rest |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...kept.map((n) => {
      const { name, markdownBytes, plain: p } = n;
      return `| ${name}${n.rows ? ` (${n.rows} rows imported)` : ''}${n.importChars ? ` (${n.importChars.toLocaleString('en-US')} characters)` : ''} | ${mb(markdownBytes / 2 ** 20)} | ${sized(n)} | ${p.stateBytes ? mb(p.stateBytes / 2 ** 20) : '?'} | ${perBlock(n)} | ${mb(p.baseMb)} | ${figures(p.phases.create)} | ${figures(p.phases.save)} | ${figures(p.phases.export)} | ${mb(p.phases.save?.restMb)} | ${figures(p.phases.wake)} | ${mb(p.phases.wake?.restMb)} |`;
    }),
  ];
  const refusals = notes.filter((n) => n.refused);
  if (refusals.length) {
    lines.push('', '| Past a cap | Characters | Refused with |', '| --- | --- | --- |', ...refusals.map((n) => `| ${n.name} | ${mb(n.markdownBytes / 2 ** 20)} | ${n.plain.refused ?? n.plain.failed?.message ?? '?'} (expected ${n.refused}) |`));
  }
  if (bisect && kept.some((n) => n.needs)) {
    lines.push(
      '',
      `Heap each phase needs: the smallest \`--max-heap-size\` (to ${NEED_STEP_MB} MB) it completes under in ${NEED_RUNS} of ${NEED_RUNS} fresh workerds. Wake: a DocDO loading the saved note; save: a wake, one small write, then the save (compaction and search feed); export: a wake, then the export (what the search feed and a download run). Budgets for the notes at the caps: each phase at most ${PHASE_LIMIT_MB.toFixed(1)} MB (${HEAP_BUDGET_MB} MB less ${BUDGET_MARGIN * 100}%), at rest at most ${REST_LIMIT_MB.toFixed(1)} MB (${REST_BUDGET_MB} MB less ${BUDGET_MARGIN * 100}%). A grown table's create is the import of the largest table an import takes. Notes at the structure ceiling (${STRUCT_CEILING.toLocaleString('en-US')} structs: the cap and its headroom, reached by one-character deletions over a socket, the next one refused) are held to ${HEAP_BUDGET_MB} MB and ${REST_BUDGET_MB} MB, the margin the headroom spends. A note stored past the cap under the earlier limit of ${EARLIER_STRUCT_CAP.toLocaleString('en-US')} and taken by deletions to the earlier ceiling (${STRUCT_DELETE_CEILING.toLocaleString('en-US')}) is held to the same for its wake, save and export; its create was the earlier build's.`,
      '',
      '| Note | At rest | Create needs | Wake needs | Save needs | Export needs |',
      '| --- | --- | --- | --- | --- | --- |',
      ...kept.map((note) => {
        const { name, budget, plain: p, needs: n } = note;
        const [limit, restLimit] = budget ? limitsFor(note) : [null, null];
        return `| ${name} | ${within(p.phases.save?.restMb, restLimit)} | ${within(n?.create, limit)} | ${within(n?.wake, limit)} | ${within(n?.save, limit)} | ${within(n?.export, limit)} |`;
      }),
    );
  }
  for (const e of edited) {
    lines.push(
      '',
      `${e.name}: ${e.start.structs.toLocaleString('en-US')} structs (${e.start.chars.toLocaleString('en-US')} characters) before; structs every ${e.every.toLocaleString('en-US')} edits (information only; the structure guard is ${STRUCT_CAP.toLocaleString('en-US')}, ${STRUCT_CEILING.toLocaleString('en-US')} for a write of only deletions):`,
      '',
      `| Edits | ${e.counts.map((_, i) => ((i + 1) * e.every).toLocaleString('en-US')).join(' | ')} |`,
      `| ${['---', ...e.counts.map(() => '---')].join(' | ')} |`,
      `| Structs | ${e.counts.map((count) => count.toLocaleString('en-US')).join(' | ')} |`,
    );
  }
  const report = lines.join('\n');
  console.log(report);
  const bare = (run) => (run ? { ...run, logs: undefined } : run);
  writeFileSync(join(OUT, 'memory.json'), `${JSON.stringify({ notes: notes.map((n) => ({ ...n, measured: bare(n.measured), plain: bare(n.plain) })), edited }, null, 2)}\n`);
  for (const n of notes) {
    if (n.measured.failed) console.error(`${n.name} (traced):\n${n.measured.logs}`);
    if (n.plain.failed) console.error(`${n.name} (untraced):\n${n.plain.logs}`);
  }
  const traces = kept.map(({ name, measured: m }) => [
    `- ${name}: a plain Y.Doc of the note ${mb(m.copyMb)} (${m.structs} structs, ${Math.round((m.copyMb * 2 ** 20) / m.structs)} B each);`,
    PHASES.flatMap((phase) => (m.phases[phase]?.marks ?? []).map(({ label, mb: at }) => `${label} ${mb(at)}`)).join(', '),
  ].join(' '));
  const details = traces.length ? ['', 'Traced run: heap after a full GC at each phase of the server write and the export:', '', ...traces].join('\n') : '';
  console.log(details);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n${details}\n`);
  const problems = memoryProblems(notes);
  if (problems.length > 0) {
    console.error(`measure-memory: ${problems.join('; ')}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`measure-memory: ${error.stack ?? error.message}`);
    process.exitCode = 1;
  });
}
