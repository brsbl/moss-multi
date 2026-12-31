// Edits in the gaps inside one pass. Each scenario makes up a folder, copies it up, and edits both sides; then the
// same pass is run once for every point inside it (after each read, before each push, suggestion or rename, before a
// file is written) and every action there: her edit lands on the server, an agent saves the file (an edit, or an old
// save over what came in since), or the process is stopped and started again. After each, the sync runs until quiet,
// and each word either of them typed must be in the file, on the server, or in her list. A word an agent typed and
// then saved over before the sync ever read it is not one the sync could keep; those are counted apart.
// The points come from the seed alone: a pass with no edits is run twice and must pass the same points, and every
// interleaving must reach its planned point, so the count is the same on any machine, however busy.
// The scenarios run in shards of SHARD seeds, each its own test with its own time limit, all checked the same way.
// By default seeds 1 to 200 run (four shards, what CI runs). By hand, the full set:
//   NOTES_INTERLEAVE_RUNS=1000 npx vitest run --maxWorkers=1 --project unit packages/cli/src/notes/interleave.test.ts
// NOTES_INTERLEAVE_SEED runs one seed alone.
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { generate, rng } from './made-up.ts';
import { MemoryServer } from './memory-remote.ts';
import { NotesSync, Stop } from './service.ts';

const RUNS = Number(process.env.NOTES_INTERLEAVE_RUNS ?? 200);
const SHARD = 50;
const scratch = mkdtempSync(join(tmpdir(), 'mm-interleave-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

class Killed extends Stop {}

type Action = 'her' | 'agent' | 'old-save' | 'kill';
const ACTIONS: Action[] = ['her', 'agent', 'old-save', 'kill'];

interface Tally {
  scenarios: number;
  interleavings: number;
  words: number;
  unread: number;
  failures: { scenario: number; word: string; at: string }[];
  /** Words an old save replaced at their very place with another word: the accepted gap, kept in the saved versions. */
  sameSpot: number;
  /** Lines an agent's save reworded (sharing most words, or two long ones): an edit that goes through, by the rule. */
  reworded: number;
  /** Interleavings planned from the seeds, and those whose pass did not reach its planned point. */
  planned: number;
  offPlan: { scenario: number; k: number; planned: string; got: string }[];
  sameSpotUnsaved: number;
  points: Record<string, number>;
  /** Interleavings that ended with a note stopped, by why; and words found only in a stopped note's saved versions. */
  stops: Record<string, number>;
  keptWhileStopped: number;
}

function letters(n: number): string {
  let s = '';
  do {
    s = String.fromCharCode(97 + (n % 26)) + s;
    n = Math.floor(n / 26);
  } while (n > 0);
  return s;
}

/** Puts token into text: at the end of a line with words, or as a new paragraph; never the first line (the title). */
function insert(text: string, token: string, r: () => number, from: number): string {
  const lines = text.split('\n');
  const spots = [...lines.keys()].filter((i) => i >= from && /[a-z]{3}/i.test(lines[i]!) && !/^(---|\x60\x60\x60|~~~|\||%%)/.test(lines[i]!.trim()));
  if (!spots.length || r() < 0.25) {
    const at = lines.length - (lines[lines.length - 1] === '' ? 1 : 0);
    // Many words, so two new lines rarely share most of theirs (that would be a rewording, which goes through).
    const pool = 'acorn badger bramble cobble dapple ermine fennel gossamer hazel inkwell jasper kelp larkspur marrow nutmeg oxbow parsnip quill rushes sorrel tansy upland vervain wicker yeoman zinnia alder bracken clover dunlin elder fescue gorse heather iris jackdaw knoll lichen moss nettle osier plover quince reed sedge thrift umbel vetch wren yew bluebell catkin'.split(' ');
    if (process.env.NOTES_INTERLEAVE_SMALL) pool.length = 12;
    const words = Array.from({ length: 4 }, () => pool[Math.floor(r() * pool.length)]!);
    lines.splice(at, 0, '', words[0]!.charAt(0).toUpperCase() + words[0]!.slice(1) + ' ' + token + ' ' + words.slice(1).join(' ') + '.');
    return lines.join('\n');
  }
  const i = spots[Math.floor(r() * spots.length)]!;
  lines[i] = lines[i] + ' ' + token;
  return lines.join('\n');
}

async function scenario(seed: number, t: Tally): Promise<void> {
  const r = rng(seed * 7919 + 13);
  const root = join(scratch, 'n' + seed);
  const stateDir = join(scratch, 's' + seed);
  mkdirSync(root, { recursive: true });
  generate(root, 1 + Math.floor(r() * 2), seed);
  const server = new MemoryServer();
  let n = 0;
  const token = (who: 'her' | 'agt') => who + 'w' + letters(seed * 4099 + n++);
  let sync = new NotesSync({ root, stateDir, remote: server.remote(), listInApp: true });
  await sync.round();
  const notes = [...sync.notes.values()].map((st) => ({ docId: st.docId, rel: st.rel }));
  const path = (rel: string) => join(root, rel);
  const fileOf = (rel: string) => readFileSync(path(rel), 'utf8');
  const relOf = (docId: string) => sync.notes.get(docId)?.rel ?? notes.find((x) => x.docId === docId)!.rel;
  let clock = 4_102_444_800;
  const save = (rel: string, text: string) => {
    writeFileSync(path(rel), text);
    // A clock of its own, ahead of the sync's writes, so a save's time never depends on how busy the machine is.
    clock += 2;
    utimesSync(path(rel), clock, clock);
  };
  // What an agent read at the start: its old save writes this back, with its own word.
  const read0 = new Map(notes.map((x) => [x.docId, fileOf(x.rel)]));
  type Typed = { word: string; docId: string; agent: boolean; read: boolean };
  const pre: Typed[] = [];
  const her = (list: Typed[], docId: string) => {
    const w = token('her');
    list.push({ word: w, docId, agent: false, read: true });
    server.her(docId, (text) => insert(text, w, r, 0));
  };
  const agent = (list: Typed[], docId: string, old: boolean) => {
    const w = token('agt');
    list.push({ word: w, docId, agent: true, read: false });
    save(relOf(docId), insert(old ? read0.get(docId)! : fileOf(relOf(docId)), w, r, 1));
  };
  for (const x of notes) {
    if (r() < 0.7) her(pre, x.docId);
    if (r() < 0.6) agent(pre, x.docId, false);
  }
  // The starting point of every interleaving.
  const snapRoot = join(scratch, 'snap-n' + seed);
  const snapState = join(scratch, 'snap-s' + seed);
  cpSync(root, snapRoot, { recursive: true, preserveTimestamps: true });
  cpSync(stateDir, snapState, { recursive: true, preserveTimestamps: true });
  const clock0 = clock;
  const snapServer = server.snapshot();
  const reset = () => {
    // Emptied and filled in place: the folder itself stays the one the sync first used (a replaced folder stops it).
    for (const [dir, snap] of [[root, snapRoot], [stateDir, snapState]] as const) {
      for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
      cpSync(snap, dir, { recursive: true, preserveTimestamps: true });
    }
    clock = clock0;
    server.restore(snapServer);
  };

  /** One pass with action at point k (none when k < 0); answers the points the pass passed, in order. */
  const one = async (k: number, action: Action, target: string): Promise<string[]> => {
    reset();
    const typed: Typed[] = pre.map((x) => ({ ...x }));
    const passed: string[] = [];
    let at = '';
    const seen = (rel: string) => {
      const text = fileOf(rel);
      for (const x of typed) if (x.agent && !x.read && relOf(x.docId) === rel && text.includes(x.word)) x.read = true;
    };
    const point = (name: string, rel?: string) => {
      if (name === 'file-read' && rel) seen(rel);
      if (passed.push(name) - 1 !== k) return;
      at = name;
      if (action === 'kill') throw new Killed('stopped at ' + name);
      if (action === 'her') her(typed, target);
      else agent(typed, target, action === 'old-save');
    };
    server.hook = (p) => point(p);
    sync = new NotesSync({ root, stateDir, remote: server.remote(), listInApp: true, hook: (p, rel) => point(p, rel) });
    try {
      await sync.round();
    } catch (error) {
      if (!(error instanceof Killed)) throw error;
    }
    if (k < 0) return passed;
    // Every pass up to point k must go the planned way, or the scenario tested less than it planned.
    if (at !== plan[k] || passed.slice(0, k + 1).join() !== plan.slice(0, k + 1).join()) {
      t.offPlan.push({ scenario: seed, k, planned: plan[k]!, got: (at || 'ended after ' + passed.length) + ' ' + sync.notices.map((y) => y.message).join(' | ').slice(0, 300) });
      return passed;
    }
    t.interleavings++;
    t.points[at] = (t.points[at] ?? 0) + 1;
    // Started again with no more edits, until it is quiet.
    server.hook = undefined;
    sync = new NotesSync({ root, stateDir, remote: server.remote(), listInApp: true, hook: (p, rel) => p === 'file-read' && seen(rel) });
    for (let i = 0; i < 4; i++) await sync.round();
    for (const st of sync.notes.values()) if (st.stopped) t.stops[st.stopped.why.replace(/"[^"]*"/g, '"…"')] = (t.stops[st.stopped.why.replace(/"[^"]*"/g, '"…"')] ?? 0) + 1;
    for (const x of typed) {
      if (x.agent && !x.read) {
        t.unread++;
        continue;
      }
      t.words++;
      const where = fileOf(relOf(x.docId)) + '\n' + (server.docs.get(x.docId)?.title ?? '') + '\n' + (server.docs.get(x.docId)?.text ?? '') + '\n' + server.listText(x.docId);
      if (!where.includes(x.word) && sameSpot(x.word, x.docId, where)) continue;
      if (!where.includes(x.word) && reworded(x.word, x.docId, where)) continue;
      if (!where.includes(x.word) && sync.notes.get(x.docId)?.stopped && inVersions(x.word, x.docId)) {
        t.keptWhileStopped++;
        continue;
      }
      if (!where.includes(x.word)) {
        t.failures.push({ scenario: seed, word: x.word, at: action + ' at ' + at + ' (' + k + ')' });
        if (process.env.NOTES_INTERLEAVE_DEBUG === action + ':' + k) {
          const grep = (s: string) => process.env.NOTES_INTERLEAVE_FULL ? s : s.split('\n').filter((l) => /(her|agt)w[a-z]+/.test(l)).join('\n');
          console.log('LOST ' + x.word + ' typed ' + typed.map((y) => y.word + (y.read ? '' : '?')).join(' ') + '\nNOTICES ' + sync.notices.map((y) => y.message).join(' | ') + '\nFILE\n' + grep(fileOf(relOf(x.docId))) + '\nSERVER\n' + grep(server.docs.get(x.docId)?.text ?? '') + '\nLIST\n' + grep(server.listText(x.docId)) + '\nREAD0\n' + grep(read0.get(x.docId)!) + '\nPRE-FILE\n' + grep(readFileSync(join(snapRoot, relOf(x.docId)), 'utf8')));
        }
      }
    }
    return passed;
  };

  /**
   * The accepted gap: an old save that changes the very word she (or an agent) just changed, at its place, goes
   * through as an edit; the word stays in the saved versions (and the server's history).
   */
  const sameSpot = (word: string, docId: string, where: string): boolean => {
    const versions = join(stateDir, 'versions', docId);
    let texts: string[] = [];
    try {
      texts = readdirSync(versions).map((f) => readFileSync(join(versions, f), 'utf8'));
    } catch {
      // None saved.
    }
    const mask = (l: string) => l.replace(/(her|agt)w[a-z]+/g, '#');
    const now = new Set(where.split('\n').map(mask));
    const was = texts.flatMap((x) => x.split('\n')).filter((l) => l.includes(word));
    if (!was.some((l) => now.has(mask(l)))) return false;
    t.sameSpot++;
    if (!texts.some((x) => x.includes(word))) t.sameSpotUnsaved++;
    return true;
  };

  /** A stopped note keeps the file as it was in the saved versions. */
  const inVersions = (word: string, docId: string): boolean => {
    try {
      const dir = join(stateDir, 'versions', docId);
      return readdirSync(dir).some((f) => readFileSync(join(dir, f), 'utf8').includes(word));
    } catch {
      return false;
    }
  };

  /** A line with the word, in a saved version, that a line now rewords (the rule's own test for a rewording). */
  const reworded = (word: string, docId: string, where: string): boolean => {
    const versions = join(stateDir, 'versions', docId);
    let texts: string[] = [];
    try {
      texts = readdirSync(versions).map((f) => readFileSync(join(versions, f), 'utf8'));
    } catch {
      // None saved.
    }
    const W = (l: string) => l.match(/[a-z]+/gi) ?? [];
    const was = texts.flatMap((x) => x.split('\n')).filter((l) => l.includes(word));
    const hit = was.some((l) => {
      const theirs = new Set(W(l));
      return where.split('\n').some((n) => {
        const w = W(n);
        const h = w.filter((x) => theirs.has(x));
        // Only an agent's own new line (it holds that agent's word) rewords another.
        return w.length > 0 && !n.includes(word) && /agtw[a-z]+/.test(n) && (h.length / w.length >= 0.5 || h.filter((x) => x.length >= 4).length >= 2);
      });
    });
    if (hit) t.reworded++;
    return hit;
  };

  // The plan: the points a pass with no edits passes, from the seed alone. Two probes must agree, and every
  // interleaving below must reach its planned point, whatever the load.
  const plan = await one(-1, 'her', notes[0]!.docId);
  const again = await one(-1, 'her', notes[0]!.docId);
  if (again.join() !== plan.join()) t.offPlan.push({ scenario: seed, k: -1, planned: plan.join(' '), got: again.join(' ') });
  t.planned += plan.length * ACTIONS.length * notes.length;
  if (process.env.NOTES_INTERLEAVE_PLANS) console.log('plan ' + seed + ': ' + plan.join(' '));
  for (let k = 0; k < plan.length; k++) for (const action of ACTIONS) for (const x of notes) await one(k, action, x.docId);
  t.scenarios++;
  for (const p of [root, stateDir, snapRoot, snapState]) rmSync(p, { recursive: true, force: true });
}

const only = Number(process.env.NOTES_INTERLEAVE_SEED ?? 0);
const shards: [number, number][] = only ? [[only, only]] : Array.from({ length: Math.ceil(RUNS / SHARD) }, (_, k) => [k * SHARD + 1, Math.min(RUNS, (k + 1) * SHARD)]);

describe('edits in the gaps inside a pass', () => {
  it.each(shards)('seeds %i to %i: every word either of them typed is in the file, on the server, or in her list', async (from, to) => {
    const t: Tally = { scenarios: 0, interleavings: 0, words: 0, unread: 0, failures: [], points: {}, stops: {}, keptWhileStopped: 0, sameSpot: 0, sameSpotUnsaved: 0, reworded: 0, planned: 0, offPlan: [] };
    for (let seed = from; seed <= to; seed++) await scenario(seed, t);
    console.log('interleave ' + from + '-' + to + ': ' + JSON.stringify({ scenarios: t.scenarios, planned: t.planned, interleavings: t.interleavings, offPlan: t.offPlan.length, wordsChecked: t.words, wordsNeverRead: t.unread, sameSpotGap: t.sameSpot, sameSpotGapNotInVersions: t.sameSpotUnsaved, reworded: t.reworded, stops: t.stops, keptWhileStopped: t.keptWhileStopped, failures: t.failures.length, points: t.points }));
    expect(t.scenarios).toBe(to - from + 1);
    expect(t.offPlan.slice(0, 20), 'interleavings that did not reach their planned point').toEqual([]);
    expect(t.interleavings).toBe(t.planned);
    expect(t.failures.slice(0, 20)).toEqual([]);
  }, 1_200_000);
});
