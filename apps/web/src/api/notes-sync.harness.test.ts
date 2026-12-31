// The notes sync (packages/cli/src/notes) against the real server in the Node harness: the REST routes, the DocDO and
// PrincipalDO, real D1. Every note is made up by the test. Each scenario is judged against the intended result for
// both the server's text and the file, counting every word and line, and the suggestions it should make; the planted
// faults must each be caught; and the cases that went wrong before have their own tests.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { liveCredentials } from '../../../../packages/sync/src/access-epoch.ts';
import { DocDO } from '../../../../packages/sync/src/doc-do.ts';
import { d1Projections } from '../../../../packages/sync/src/doc/projections.ts';
import { PrincipalDO } from '../../../../packages/sync/src/principal-do.ts';
import { Backing, openDoc } from '../../../../packages/sync/test/harness/do-harness.ts';
import { FakeState } from '../../../../packages/sync/test/harness/workerd.ts';
import { createApi, type Api } from '../../../../packages/cli/src/api.ts';
import { checkFolder } from '../../../../packages/cli/src/notes/folder.ts';
import { lineDiff } from '../../../../packages/cli/src/notes/lines.ts';
import { applyOp, generate, pickOp, rng, type Op } from '../../../../packages/cli/src/notes/made-up.ts';
import { restRemote } from '../../../../packages/cli/src/notes/remote.ts';
import { type Fault, fileIds, type NoteState, NotesSync } from '../../../../packages/cli/src/notes/service.ts';

/** The notes a sync made, kept beside its state dir (as the CLI keeps them in its register), so lost state keeps them. */
const idsFor = (stateDir: string) => fileIds(stateDir + '-ids.json');
import { NotesService } from '../../../../packages/cli/src/notes/service-loop.ts';
import { migratedD1, type TestD1 } from '../test/d1.ts';
import { BASE, insertAgent, SECRET, signedUpUser, type TestUser } from '../test/principals.ts';
import { docAccessCheck } from '../worker/doc-access.ts';
import { handleApi } from './router.ts';

let d1: TestD1;

class NotesDocDO extends DocDO {
  static override projectionTarget = () => d1Projections(d1.db);
  static override registry = () => null;
  static override liveness = () => async (docId: string) => {
    const row = await d1.db.prepare('SELECT deleted_at FROM docs WHERE id = ?').bind(docId).first<{ deleted_at: number | null }>();
    return !row || row.deleted_at !== null;
  };
  static override access = () => docAccessCheck({ DB: d1.db });
}

class NotesPrincipalDO extends PrincipalDO {
  static override credentials = () => (sessions: string[], agents: string[]) => liveCredentials(d1.db, sessions, agents);
  static override rechecker = () => async () => undefined;
}

function namespace<T extends object>(make: (name: string) => T) {
  const made = new Map<string, T>();
  const get = (name: string) => {
    let instance = made.get(name);
    if (!instance) made.set(name, (instance = make(name)));
    return instance;
  };
  return { get, idFromName: (name: string) => ({ name, toString: () => name }) };
}

const docs = namespace((name) => openDoc(new Backing(name), NotesDocDO as never));
const docNs = { idFromName: docs.idFromName, get: (id: { name: string }) => docs.get(id.name).dobj };
/** Budgets are not what these tests are about (their own tests hold them): every token is granted. */
let metered = false;
const principals = namespace((name) => new NotesPrincipalDO(new FakeState(new Backing(name)) as never, {} as never));
const principalNs = {
  idFromName: principals.idFromName,
  get: (id: { name: string }) => new Proxy(principals.get(id.name), {
    get(target, prop) {
      if (!metered && typeof prop === 'string' && /^take\w+Token$/.test(prop)) return async () => true;
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }),
};

let env: Parameters<typeof handleApi>[1] & { BETTER_AUTH_SECRET: string; BETTER_AUTH_URL: string };
let ada: TestUser;
let agentKey: string;
let client: Api;
let scratch: string;

const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => handleApi(new Request(input as string, init), env)) as typeof fetch;

beforeAll(async () => {
  d1 = await migratedD1();
  env = { DB: d1.db, ASSETS: d1.assets, BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: BASE, DocDO: docNs as never, PrincipalDO: principalNs as never } as never;
  ada = await signedUpUser(env, 'notes-ada', 'Ada');
  agentKey = (await insertAgent(d1.db, ada)).key;
  client = createApi({ serverUrl: BASE, token: agentKey, fetchImpl });
  scratch = mkdtempSync(join(tmpdir(), 'notes-sync-'));
}, 60_000);
afterAll(async () => {
  await d1?.dispose();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const words = (s: string) => s.match(/[\p{L}\p{N}]+/gu) ?? [];
const sameWords = (a: string, b: string) => {
  const x = words(a);
  const y = words(b);
  return x.length === y.length && x.every((w, i) => w === y[i]);
};

function call(method: string, path: string, body?: unknown, who: 'ada' | 'agent' = 'ada'): Promise<Response> {
  const creds: Record<string, string> = who === 'ada' ? { cookie: ada.cookie } : { authorization: 'Bearer ' + agentKey };
  return handleApi(new Request(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', origin: BASE, ...creds },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
}

const conv = (file: string) => client.convert(file, true);
const serverText = async (docId: string) => new TextDecoder().decode(await client.content(docId));
const openCount = async (docId: string) => (await client.suggestions(docId)).length;

/** Her edit in the app: a push as Ada from the server's text now to next. */
async function herPush(docId: string, next: string): Promise<boolean> {
  const cur = await serverText(docId);
  if (cur === next) return false;
  const response = await call('POST', '/api/docs/' + docId + '/push', { newText: next, baseHash: sha(cur), baseText: cur });
  const body = (await response.json()) as { ok: boolean };
  return body.ok;
}

async function accept(docId: string, sid: string): Promise<boolean> {
  const pv = (await (await call('GET', '/api/docs/' + docId + '/suggestions/' + sid + '/preview')).json()) as { preview?: { hash: string; digest: string } };
  if (!pv.preview) return false;
  const res = await call('POST', '/api/docs/' + docId + '/suggestions/' + sid + '/accept', { previewHash: pv.preview.hash, digest: pv.preview.digest });
  return res.status === 200;
}
const reject = async (docId: string, sid: string) => (await call('POST', '/api/docs/' + docId + '/suggestions/' + sid + '/reject', {})).status === 200;
const working = async (docId: string) => (await call('GET', '/api/docs/' + docId + '/content?view=working')).text();

let seed = 100;
interface World { root: string; stateDir: string; sync: NotesSync; read(rel: string): string; write(rel: string, text: string, mtime?: number): void; rels: string[] }

/** A fresh folder of n made-up notes, synced up, with its own state outside it. */
async function world(n: number, fault: Fault = '', listInApp = false): Promise<World> {
  const root = mkdtempSync(join(scratch, 'notes-'));
  const stateDir = mkdtempSync(join(scratch, 'state-'));
  generate(root, n, seed++);
  const sync = new NotesSync({ root, stateDir, known: idsFor(stateDir), remote: restRemote(client), fault, listInApp });
  await sync.round();
  const rels = [...sync.notes.values()].map((st) => st.rel).sort();
  return {
    root, stateDir, sync, rels,
    read: (rel) => readFileSync(join(root, rel), 'utf8'),
    write: (rel, text, mtime) => {
      writeFileSync(join(root, rel), text);
      const s = (mtime ?? Date.now()) / 1000;
      utimesSync(join(root, rel), s, s);
    },
  };
}

/** A folder holding the notes given, by title and body. */
async function handmade(notes: Record<string, string>, listInApp = false): Promise<World> {
  const root = mkdtempSync(join(scratch, 'notes-'));
  const stateDir = mkdtempSync(join(scratch, 'state-'));
  for (const [title, body] of Object.entries(notes)) {
    mkdirSync(join(root, title), { recursive: true });
    writeFileSync(join(root, title, title + '.md'), '# ' + title + '\n\n' + body);
  }
  const sync = new NotesSync({ root, stateDir, known: idsFor(stateDir), remote: restRemote(client), listInApp });
  await sync.round();
  return {
    root, stateDir, sync, rels: [...sync.notes.values()].map((st) => st.rel),
    read: (rel) => readFileSync(join(root, rel), 'utf8'),
    write: (rel, text, mtime) => {
      writeFileSync(join(root, rel), text);
      const s = (mtime ?? Date.now()) / 1000;
      utimesSync(join(root, rel), s, s);
    },
  };
}

const stOf = (w: World, rel: string): NoteState => w.sync.noteOf(rel)!;

/** exact | layout inside the edited line | FAIL ... (the judge). */
function judge(fileNow: string, fileWant: string, pre: string, serverNow: string | null, serverWant: string): string {
  if (serverNow !== serverWant) return sameWords(serverNow ?? '', serverWant) ? 'FAIL server text differs from intended' : 'FAIL server words differ from intended';
  if (fileNow === fileWant) return 'exact';
  if (!sameWords(fileNow, fileWant)) return 'FAIL file words differ from intended';
  if (fileNow.trimEnd() === fileWant.trimEnd()) return 'FAIL only the blank lines at the very end differ';
  const a = fileNow.split('\n');
  const b = fileWant.split('\n');
  if (a.length !== b.length) return 'FAIL file line count differs';
  const target = new Set<number>();
  for (const h of lineDiff(pre.split('\n'), b).hunks) for (let j = h.b0; j < h.b1; j++) target.add(j);
  for (let j = 0; j < a.length; j++) if (a[j] !== b[j] && !target.has(j)) return 'FAIL bytes changed outside the edited passage';
  return 'layout inside the edited line';
}

type Tally = Record<string, Record<string, number>>;
const add = (t: Tally, group: string, outcome: string) => {
  (t[group] ??= {})[outcome] = (t[group]![outcome] ?? 0) + 1;
};
const fails = (t: Tally) => Object.entries(t).flatMap(([g, o]) => Object.entries(o).filter(([k]) => k.startsWith('FAIL')).map(([k, n]) => g + ': ' + k + ' x' + n));

/** Her edit op on the note, as the app would land it; with server-drops-word, the server also loses a word elsewhere. */
async function bbEdit(w: World, rel: string, pre: string, op: Op, fault: Fault | 'server-drops-word' = ''): Promise<{ want: string; refused: boolean }> {
  const st = stOf(w, rel);
  const want = applyOp(pre, op)!;
  if (op.kind === 'title') {
    const res = await call('PATCH', '/api/docs/' + st.docId, { title: op.title });
    return { want, refused: res.status !== 200 };
  }
  const ok = await herPush(st.docId, await conv(want));
  if (ok && fault === 'server-drops-word') {
    const now = await serverText(st.docId);
    const L = now.split('\n');
    const i = L.findIndex((l) => !l.startsWith('#') && !/tok/.test(l) && /^[A-Z][a-z]+ [a-z]{4,} /.test(l));
    if (i >= 0) {
      L[i] = L[i]!.replace(/ [a-z]{4,}/, '');
      await herPush(st.docId, L.join('\n'));
    }
  }
  return { want, refused: !ok };
}

/** Exact on both sides, with the expected number of new suggestions (at least one, or a listing, when want is -1). */
async function judgeS(w: World, rel: string, mark: number, fileWant: string, pre: string, openBefore: number, want: number): Promise<string> {
  const st = stOf(w, rel);
  const told = w.sync.notices.slice(mark).filter((x) => x.rel === rel && x.kind === 'both kept').map((x) => x.message);
  if (told.some((m) => m.startsWith('the server would not'))) return 'a change the server refused waits, each side keeps its own, listed';
  const j = judge(w.read(rel), fileWant, pre, await serverText(st.docId), await conv(fileWant));
  if (j.startsWith('FAIL')) return j;
  const n = (await openCount(st.docId)) - openBefore;
  if (want === 0 && n !== 0) return 'FAIL unexpected suggestion';
  if (want === -1 && n < 1) return told.length ? j + ', listed (no suggestion possible)' : 'FAIL nothing told';
  return want === 0 ? j : j + ', ' + n + ' suggestion' + (n === 1 ? '' : 's');
}

const KINDS = ['word', 'line', 'cell', 'item', 'check', 'section', 'delete', 'quote', 'callout', 'html', 'marker', 'marker-inside', 'legacy', 'fm', 'title'];

/** The scenarios A, N, P, C, D, E and F, with an optional planted fault. */
async function scenarios(fault: Fault | 'server-drops-word', t: Tally, sizes = { A: 16, N: 18, P: 2, C: 8 }, parts = 'ANPCDFE'): Promise<void> {
  const serviceFault: Fault = fault === 'server-drops-word' ? '' : fault;
  const r = rng(fault.length * 7 + 3);
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  let tok = 0;
  const token = (p: string) => p + 'tok' + tok++;

  // A: edits in the app, written back; a passage that cannot be written waits alone.
  if (parts.includes('A')) {
    const w = await world(sizes.A, serviceFault);
    for (const rel of w.rels) {
      if (stOf(w, rel).regions.length) {
        add(t, 'A first copy', 'a passage kept both ways at first copy');
        continue;
      }
      const pre = w.read(rel);
      const op = pickOp(pre, pick(KINDS), r, token('proto'));
      if (!op) continue;
      const e = await bbEdit(w, rel, pre, op, fault);
      if (e.refused) continue;
      const st = stOf(w, rel);
      await w.sync.syncNote(st);
      if (st.regions.length) {
        const ok = (await serverText(st.docId)) === (await conv(e.want)) && (await conv(w.read(rel))) === w.sync.view(st, await serverText(st.docId));
        add(t, 'A ' + op.kind, ok ? 'passage waits, both kept' : 'FAIL passage hold lost something');
        continue;
      }
      add(t, 'A ' + op.kind, op.kind === 'legacy' ? 'FAIL expected the passage to wait' : judge(w.read(rel), e.want, pre, await serverText(st.docId), await conv(e.want)));
    }
  }

  // N: an agent edits the latest file after her edit came in.
  if (parts.includes('N')) {
    const w = await world(sizes.N, serviceFault);
    for (const [i, rel] of w.rels.entries()) {
      const st = stOf(w, rel);
      if (st.regions.length) continue;
      const kind = ['edit', 'move', 'delete', 'reword', 'split', 'tidy'][i % 6]!;
      const herKind = kind === 'move' ? 'section' : kind === 'delete' ? 'item' : kind === 'split' || kind === 'reword' ? 'line' : 'word';
      const F0 = w.read(rel);
      const her = pickOp(F0, herKind, r, token('her'));
      if (!her) continue;
      const e = await bbEdit(w, rel, F0, her, fault);
      if (e.refused) continue;
      await w.sync.syncNote(st);
      const F1 = w.read(rel);
      if (judge(F1, e.want, F0, await serverText(st.docId), await conv(e.want)).startsWith('FAIL')) {
        add(t, 'N agent ' + kind, 'FAIL her edit did not arrive');
        continue;
      }
      const L = F1.split('\n');
      const before = await openCount(st.docId);
      let agent: string | null = null;
      let expectFile: string | null = null;
      let expectSug = 0;
      if (kind === 'edit') {
        const op = pickOp(F1, pick(['word', 'line', 'item', 'cell']), r, token('agent'));
        agent = op && applyOp(F1, op);
      } else if (kind === 'move') {
        const at = L.indexOf(her.lines![0]!);
        if (at >= 0) {
          const block = L.splice(at, her.lines!.length);
          while (L.length && L[L.length - 1] === '') L.pop();
          L.push('', ...block.filter((x, k) => k < block.length - 1 || x !== ''));
          agent = L.join('\n') + (F1.endsWith('\n') ? '\n' : '');
        }
      } else if (kind === 'delete') {
        const at = L.indexOf(her.lines![0]!);
        if (at >= 0) {
          L.splice(at, 1);
          const without = L.join('\n');
          const op = pickOp(without, 'word', r, token('agent'));
          if (op) {
            agent = applyOp(without, op);
            expectFile = applyOp(F1, op);
            expectSug = 1;
          }
        }
      } else if (kind === 'reword') {
        const at = L.findIndex((l) => l.includes(her.to!.split(' ')[2]!));
        if (at >= 0) {
          L[at] = L[at]!.replace('Proto line', 'Reworded line').replace('replaces this sentence', 'now says it better');
          agent = L.join('\n');
        }
      } else if (kind === 'split') {
        const at = L.findIndex((l) => l.includes(her.to!.split(' ')[2]!));
        if (at >= 0) {
          const ws = L[at]!.split(' ');
          L.splice(at, 1, ws.slice(0, 3).join(' ') + '.', '', ws.slice(3).join(' '));
          agent = L.join('\n');
        }
      } else agent = L.map((l) => (/^[A-Z][a-z].*\.$/.test(l) ? l.replace(/\.$/, '!') : l)).join('\n');
      if (!agent || agent === F1) continue;
      const mark = w.sync.notices.length;
      w.write(rel, agent);
      await w.sync.syncNote(st);
      add(t, 'N agent ' + kind, await judgeS(w, rel, mark, expectFile ?? agent, agent, before, expectSug));
    }
  }

  // P: a busy note: her edits and agent edits all day; every fifth agent save comes from an older copy.
  if (parts.includes('P')) {
    const w = await world(Math.max(6, sizes.P * 3), serviceFault);
    const rels = w.rels.map((rel) => [statSync(join(w.root, rel)).size, rel] as const).sort((a, b) => b[0] - a[0]).slice(0, sizes.P).map((x) => x[1]);
    for (const rel of rels) {
      const st = stOf(w, rel);
      if (st.regions.length) continue;
      const old: string[] = [];
      for (let k = 0; k < 20; k++) {
        const pre = w.read(rel);
        old.push(pre);
        const her = pickOp(pre, pick(['word', 'line', 'item', 'section']), r, token('her'));
        if (her) {
          const e = await bbEdit(w, rel, pre, her, fault);
          if (!e.refused) {
            await w.sync.syncNote(st);
            if (st.regions.length) {
              add(t, 'P her edit', 'a passage waits (listed)');
              break;
            }
            add(t, 'P her edit', judge(w.read(rel), e.want, pre, await serverText(st.docId), await conv(e.want)));
          }
        }
        const cur = w.read(rel);
        const before = await openCount(st.docId);
        const mark = w.sync.notices.length;
        if (k % 5 === 4) {
          const base0 = old[old.length - 2] ?? cur;
          const op = pickOp(base0, 'word', r, token('agent'), new Set(), cur);
          if (!op) continue;
          const E = applyOp(base0, op)!;
          const want = applyOp(cur, op);
          if (!want) continue;
          w.write(rel, E);
          await w.sync.syncNote(st);
          add(t, 'P old agent save', await judgeS(w, rel, mark, want, E, before, -1));
        } else {
          const op = pickOp(cur, pick(['word', 'line', 'item', 'cell', 'delete']), r, token('agent'), new Set(cur.split('\n').filter((l) => /tok\d/.test(l))));
          if (!op) continue;
          const E = applyOp(cur, op)!;
          w.write(rel, E);
          await w.sync.syncNote(st);
          add(t, 'P agent edits the latest file', await judgeS(w, rel, mark, E, E, before, 0));
        }
      }
    }
  }

  // C, D, F: old saves after write-backs; E: the file goes back to exactly an earlier version.
  const stale = async (name: string, nEdits: number, sameLine: boolean) => {
    const w = await world(sizes.C, serviceFault);
    for (const rel of w.rels) {
      const st = stOf(w, rel);
      if (st.regions.length) continue;
      const W0 = w.read(rel);
      const sop = pickOp(W0, sameLine ? 'word' : pick(['word', 'line', 'item']), r, token('agent'));
      if (!sop) continue;
      const E = applyOp(W0, sop)!;
      const ops: Op[] = [];
      let cur = W0;
      const used = new Set<string>([sop.anchor]);
      for (let k = 0; k < nEdits; k++) {
        let op: Op | null;
        if (sameLine) {
          const ws = sop.anchor.match(/\b[A-Za-z]{4,}\b/g)?.filter((x) => !/tok/.test(x)) ?? [];
          op = ws.length ? { kind: 'word', anchor: sop.anchor, word: ws[ws.length - 1]!, to: token('proto') } : null;
        } else op = pickOp(cur, pick(['word', 'line', 'cell', 'item', 'section']), r, token('proto'), used, E);
        if (!op) break;
        const e = await bbEdit(w, rel, cur, op, fault);
        if (e.refused) break;
        await w.sync.syncNote(st);
        if (st.regions.length || judge(w.read(rel), e.want, cur, await serverText(st.docId), await conv(e.want)).startsWith('FAIL')) {
          add(t, name, st.regions.length ? 'a passage waits before the old save' : 'FAIL write-back before the old save');
          ops.length = 0;
          break;
        }
        ops.push(op);
        cur = w.read(rel);
        used.add(op.anchor);
        for (const l of op.lines ?? []) used.add(l);
      }
      if (!ops.length) continue;
      const before = await openCount(st.docId);
      const mark = w.sync.notices.length;
      w.write(rel, E);
      await w.sync.syncNote(st);
      if (sameLine) {
        const j = await judgeS(w, rel, mark, cur, E, before, -1);
        const sameWord = ops[0]!.word === sop.word;
        add(t, name, j.startsWith('FAIL') && sameWord ? 'both changed the same word: the agent\'s went through' : j);
        continue;
      }
      let want: string | null = E;
      for (const op of ops) want = want === null ? null : applyOp(want, op);
      if (want === null) continue;
      add(t, name, await judgeS(w, rel, mark, want, E, before, -1));
    }
  };
  if (parts.includes('C')) await stale('C old agent write', 1, false);
  if (parts.includes('D')) await stale('D three write-backs, then the oldest agent save', 3, false);
  if (parts.includes('F')) await stale('F old save on the same line', 1, true);
  if (parts.includes('E')) {
    const w = await world(Math.max(4, sizes.C / 2), serviceFault);
    for (const rel of w.rels) {
      const st = stOf(w, rel);
      if (st.regions.length) continue;
      const W0 = w.read(rel);
      const op = pickOp(W0, 'word', r, token('proto'));
      if (!op) continue;
      const e = await bbEdit(w, rel, W0, op, fault);
      if (e.refused) continue;
      await w.sync.syncNote(st);
      const W1 = w.read(rel);
      const before = await openCount(st.docId);
      const mark = w.sync.notices.length;
      w.write(rel, W0);
      await w.sync.syncNote(st);
      add(t, 'E file back to exactly an earlier version', await judgeS(w, rel, mark, W1, W0, before, -1));
    }
  }
}

describe('the notes sync against the real server', () => {
  it('creates a note under the id moss gave it: the owner only, never over another note', async () => {
    const id = '0e1f2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b';
    const made = await call('POST', '/api/docs', { id, markdown: '# Chosen\n\nBody.\n', titleLine: true }, 'agent');
    expect(made.status, 'an agent of the owner, in the owner\'s vault').toBe(201);
    expect(((await made.json()) as { doc: { id: string } }).doc.id).toBe(id);
    const again = await call('POST', '/api/docs', { id, markdown: 'Other.' });
    expect(again.status, 'the id is taken').toBe(409);
    expect(await serverText(id)).toBe(await conv('# Chosen\n\nBody.\n'));
    const bad = await call('POST', '/api/docs', { id: 'not-a-uuid', markdown: 'x' });
    expect(bad.status).toBe(400);
    // Someone who may add notes to Ada's vault but does not own it cannot choose an id.
    const bo = await signedUpUser(env, 'notes-bo', 'Bo');
    await d1.db.prepare('INSERT INTO folder_members (folder_id, principal_id, principal_type, role, added_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(ada.homeId, bo.id, 'user', 'editor', 'test', Date.now()).run();
    const theirs = await handleApi(new Request(BASE + '/api/docs', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: BASE, cookie: bo.cookie },
      body: JSON.stringify({ id: '1e1f2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b', markdown: 'x', folderId: ada.homeId }),
    }), env);
    expect(theirs.status).toBe(403);
    const trashed = await call('DELETE', '/api/docs/' + id);
    expect(trashed.status).toBe(200);
    expect((await call('POST', '/api/docs', { id, markdown: 'x' })).status, 'a note in Trash keeps its id').toBe(409);
  });

  it('converts a file to its server form without storing anything, for a signed-in caller only', async () => {
    const res = await call('POST', '/api/convert', { markdown: '# Title\n\n* one\n* two\n', titleLine: true }, 'agent');
    expect(res.status).toBe(200);
    const content = ((await res.json()) as { content: string }).content;
    const made = (await (await call('POST', '/api/docs', { markdown: '# Title\n\n* one\n* two\n', titleLine: true })).json()) as { doc: { id: string } };
    expect(content, 'what a note created from the file exports').toBe(await serverText(made.doc.id));
    const anon = await handleApi(new Request(BASE + '/api/convert', { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: '{"markdown":"x"}' }), env);
    expect(anon.status).toBe(401);
    expect((await call('POST', '/api/convert', { markdown: 3 })).status).toBe(400);
    metered = true;
    try {
      let last = 200;
      for (let i = 0; i < 301 && last === 200; i++) last = (await call('POST', '/api/convert', { markdown: 'x' + i }, 'agent')).status;
      expect(last, 'past the per-person rate').toBe(429);
    } finally {
      metered = false;
    }
  });

  it('runs the scenarios with nothing wrong in any of them', async () => {
    const t: Tally = {};
    await scenarios('', t);
    console.log(JSON.stringify(t, null, 1));
    expect(fails(t)).toEqual([]);
    expect(Object.keys(t).length).toBeGreaterThan(10);
  }, 900_000);

  const PARTS: Record<string, string> = { 'server-drops-word': 'AN', 'cut-neighbours': 'AN', 'extra-line': 'AN', 'first-version': 'NC', 'no-put-back-guard': 'NC' };
  for (const fault of ['server-drops-word', 'cut-neighbours', 'extra-line', 'first-version', 'no-put-back-guard'] as const) {
    it('catches the planted fault ' + fault, async () => {
      const t: Tally = {};
      await scenarios(fault, t, { A: 10, N: 12, P: 1, C: 6 }, PARTS[fault]);
      expect(fails(t).length, JSON.stringify(t)).toBeGreaterThan(0);
    }, 900_000);
  }
});

const lines = (...ls: string[]) => ls.join('\n') + '\n';
/** Her edit in the app: the server's text with from replaced by to. */
async function herReplace(docId: string, from: string, to: string): Promise<void> {
  const cur = await serverText(docId);
  expect(cur.includes(from), 'her edit finds ' + from).toBe(true);
  expect(await herPush(docId, cur.replace(from, to))).toBe(true);
}

describe('the cases that went wrong before', () => {
  it('an old agent save over a line the agent just rewrote, beside bold words the file writes its own way, writes the agent line back', async () => {
    const w = await handmade({ 'Bold Old Save': lines('Alpha basil cedar delta ember fable.', '', '**cedar** **copper** Ribbon thistle lumen zephyr indigo linen.', '', 'Garnet harbor indigo juniper kestrel.') });
    const rel = w.rels[0]!;
    const st = stOf(w, rel);
    const old = w.read(rel);
    const latest = old.replace('**cedar** **copper** Ribbon thistle lumen zephyr indigo linen.', 'Proto line agenttok1 replaces this sentence.');
    w.write(rel, latest);
    await w.sync.syncNote(st);
    expect(await serverText(st.docId)).toBe(await conv(latest));
    // The older copy, with the agent's own word change elsewhere.
    const E = old.replace('basil', 'agenttok2');
    const want = latest.replace('basil', 'agenttok2');
    w.write(rel, E);
    await w.sync.syncNote(st);
    expect(await serverText(st.docId), 'the agent line stays on the server').toBe(await conv(want));
    expect(w.read(rel), 'and is written back into the file').toBe(want);
    expect(st.regions).toEqual([]);
    expect(await openCount(st.docId), 'the put-back is one suggestion').toBe(1);
  });

  it('her edit beside a put-back that waits reaches the file, and after she accepts the removal both sides are in step', async () => {
    const w = await handmade({ 'Waiting Item': lines('- Amber basil cedar.', '- Delta ember fable.', '', 'Garnet harbor indigo juniper kestrel lumen.', '', '**glacier** **canyon** Ridge thistle prairie walnut.', '', 'Meadow nectar orchid pebble quartz.') });
    const rel = w.rels[0]!;
    const st = stOf(w, rel);
    const item = '- Proto item hertok1';
    expect(await herPush(st.docId, await conv(w.read(rel).replace('- Amber basil cedar.\n', '- Amber basil cedar.\n' + item + '\n')))).toBe(true);
    await w.sync.syncNote(st);
    expect(w.read(rel)).toContain(item);
    // An agent removes her new item and edits another line: her item stays, the removal is one suggestion.
    w.write(rel, w.read(rel).replace(item + '\n', '').replace('nectar', 'agenttok2'));
    await w.sync.syncNote(st);
    expect(w.read(rel)).toContain(item);
    expect(await serverText(st.docId)).toContain('agenttok2');
    expect(st.putbacks.length).toBe(1);
    // She edits the bold line while that waits.
    await herReplace(st.docId, 'glacier', 'bbtok3');
    await w.sync.syncNote(st);
    expect(w.read(rel), 'her edit reaches the file').toContain('bbtok3');
    expect(st.regions).toEqual([]);
    expect(await openCount(st.docId)).toBe(1);
    // She accepts the removal.
    expect(await accept(st.docId, st.putbacks[0]!.id)).toBe(true);
    await w.sync.syncNote(st);
    const S = await serverText(st.docId);
    expect(S).not.toContain('hertok1');
    expect(w.read(rel)).not.toContain('hertok1');
    expect(await openCount(st.docId)).toBe(0);
    expect(await conv(w.read(rel)), 'in step').toBe(S);
    expect(await w.sync.inStep(st)).toBe(true);
  });

  it('an agent edit inside a passage that already waits leaves her version on the server and keeps one entry', async () => {
    const w = await handmade({ 'Clash Twice': lines('Alpha line stays here today.', '', 'Bravo line will change soon.', '', 'Charlie line stays here too.') });
    const rel = w.rels[0]!;
    const st = stOf(w, rel);
    await herReplace(st.docId, 'Bravo line will change soon.', 'Bravo line changed by her.');
    w.write(rel, w.read(rel).replace('Bravo line will change soon.', 'Bravo line changed by agent.'));
    await w.sync.syncNote(st);
    expect(await serverText(st.docId)).toContain('Bravo line changed by her.');
    expect(w.read(rel)).toContain('Bravo line changed by agent.');
    expect(st.regions.length).toBe(1);
    // The agent edits that passage again, and another line.
    const next = w.read(rel).replace('Bravo line changed by agent.', 'Bravo line changed by agent, twice.').replace('here today', 'here tomorrow');
    w.write(rel, next);
    await w.sync.syncNote(st);
    const S = await serverText(st.docId);
    expect(S, 'her words stay; the other edit goes through').toBe(await conv(next.replace('Bravo line changed by agent, twice.', 'Bravo line changed by her.')));
    expect(w.read(rel)).toBe(next);
    expect(st.regions.length).toBe(1);
    expect(await openCount(st.docId)).toBeLessThanOrEqual(1);
  });

  it('every note left at once is written, or counted as waiting; a leave writes at once and a pause after a quiet second', async () => {
    const w = await world(30);
    const listing = new Map<string, { id: string; title: string; createdAt: number; updatedAt: number; leftAt?: number }>();
    for (const st of w.sync.notes.values()) listing.set(st.docId, { id: st.docId, title: st.seenTitle ?? '', createdAt: st.epoch, updatedAt: 1, leftAt: 0 });
    const service = new NotesService({ sync: w.sync, changes: async () => new Map([...listing].map(([k, v]) => [k, { ...v }])), debounceMs: 1000 });
    const written = new Map<string, number>();
    w.sync.onWrite = (rel) => written.set(rel, performance.now());
    await service.poll();
    const r = rng(99);
    let n = 0;
    const edit = async (st: NoteState) => {
      const pre = w.read(st.rel);
      const op = pickOp(pre, 'word', r, 'delaytok' + n++);
      if (!op) return null;
      const want = applyOp(pre, op)!;
      if (!(await herPush(st.docId, await conv(want)))) return null;
      listing.get(st.docId)!.updatedAt++;
      return op.to!;
    };
    const notes = [...w.sync.notes.values()].filter((st) => !st.regions.length);
    // Typing, then she leaves the note.
    const leave: number[] = [];
    for (const st of notes.slice(0, 5)) {
      if (!(await edit(st))) continue;
      await service.poll();
      const at = performance.now();
      listing.get(st.docId)!.leftAt = Date.now();
      await service.poll();
      await service.idle();
      leave.push((written.get(st.rel) ?? Infinity) - at);
    }
    expect(Math.max(...leave), 'from leaving to the file').toBeLessThan(900);
    // A pause while still in the note.
    const pause: number[] = [];
    for (const st of notes.slice(5, 8)) {
      if (!(await edit(st))) continue;
      const at = performance.now();
      await service.poll();
      await service.idle();
      pause.push((written.get(st.rel) ?? Infinity) - at);
    }
    expect(Math.min(...pause)).toBeGreaterThanOrEqual(950);
    expect(Math.max(...pause)).toBeLessThan(2500);
    // Every note edited, then each left at once.
    const tokens = new Map<NoteState, string>();
    for (const st of notes) {
      const tok = await edit(st);
      if (tok) tokens.set(st, tok);
      listing.get(st.docId)!.leftAt = Date.now() + 1;
    }
    await service.poll();
    await service.idle();
    const lost = [...tokens].filter(([st, tok]) => !w.read(st.rel).includes(tok) && !st.regions.length);
    expect(lost.map(([st]) => st.rel), 'never written and not counted as waiting').toEqual([]);
    const waiting = [...tokens].filter(([st, tok]) => !w.read(st.rel).includes(tok)).length;
    expect(w.sync.waiting().filter((x) => x.what === 'passage').length).toBeGreaterThanOrEqual(waiting);
  }, 300_000);
});

describe('the accepted gap, and the quiet-time check', () => {
  it('an old save that changes the very word she changed goes through, and her word is kept in both histories', async () => {
    const w = await handmade({ 'Same Word': lines('Alpha basil cedar delta ember fable.', '', 'Garnet harbor indigo juniper kestrel.') });
    const rel = w.rels[0]!;
    const st = stOf(w, rel);
    const old = w.read(rel);
    await herReplace(st.docId, 'basil', 'hertok1');
    await w.sync.syncNote(st);
    expect(w.read(rel)).toContain('hertok1');
    w.write(rel, old.replace('basil', 'agenttok2'));
    await w.sync.syncNote(st);
    expect(await serverText(st.docId), 'the agent word goes through').toContain('agenttok2');
    expect(w.read(rel)).toContain('agenttok2');
    // The file's earlier versions, outside the folder.
    const kept = w.sync.versions.list(st.docId).map((n) => w.sync.versions.read(st.docId, n) ?? '');
    expect(kept.some((text) => text.includes('hertok1')), 'a saved earlier version of the file holds her word').toBe(true);
    const n = kept.findIndex((text) => text.includes('hertok1')) + 1;
    expect(w.sync.putBack(st.docId, w.sync.versions.list(st.docId)[n - 1])).not.toBeNull();
    expect(w.read(rel), 'and putting it back restores it').toContain('hertok1');
    // The note's version history on the server.
    const versions = ((await (await call('GET', '/api/docs/' + st.docId + '/versions')).json()) as { versions: { id: string }[] }).versions;
    let inHistory = false;
    for (const v of versions) {
      const body = (await (await call('GET', '/api/docs/' + st.docId + '/versions/' + v.id)).json()) as { version: { markdown: string } };
      if (body.version.markdown.includes('hertok1')) inHistory = true;
    }
    expect(inHistory, 'a version in the note\'s history holds her word').toBe(true);
  });

  it('a file left behind is found when the note is quiet and written back by passage; one in step is left alone', async () => {
    const root = mkdtempSync(join(scratch, 'notes-'));
    const stateDir = mkdtempSync(join(scratch, 'state-'));
    mkdirSync(join(root, 'Behind'));
    writeFileSync(join(root, 'Behind', 'Behind.md'), lines('# Behind', '', 'Alpha basil cedar delta.', '', 'Garnet harbor indigo.'));
    const faulty = new NotesSync({ root, stateDir, known: idsFor(stateDir), remote: restRemote(client), fault: 'stale-file', listInApp: false });
    await faulty.round();
    const st = faulty.noteOf('Behind/Behind.md')!;
    await herReplace(st.docId, 'basil', 'hertok1');
    await faulty.syncNote(st);
    expect(readFileSync(join(root, 'Behind', 'Behind.md'), 'utf8'), 'the planted fault left the file behind').not.toContain('hertok1');
    const sync = new NotesSync({ root, stateDir, known: idsFor(stateDir), remote: restRemote(client), listInApp: false });
    const again = sync.noteOf('Behind/Behind.md')!;
    expect(await sync.quietCheck(again)).toBe('repaired');
    expect(readFileSync(join(root, 'Behind', 'Behind.md'), 'utf8')).toContain('hertok1');
    expect(await sync.inStep(again)).toBe(true);
    expect(await sync.quietCheck(again)).toBe('same');
  });
});

describe('the kept-both list in the app', () => {
  it('lists a clash a suggestion cannot hold as a comment on the passage; resolving it writes the app\'s version to the file', async () => {
    const w = await handmade({ 'Listed Clash': lines('Alpha line stays here today.', '', 'Bravo line will change soon.', '', 'Charlie line stays here too.') }, true);
    const rel = w.rels[0]!;
    const st = stOf(w, rel);
    await herReplace(st.docId, 'Bravo line will change soon.', 'Bravo line changed by her.');
    w.write(rel, w.read(rel).replace('Bravo line will change soon.', 'Bravo line changed by agent.'));
    await w.sync.syncNote(st);
    expect(st.regions.length).toBe(1);
    const region = st.regions[0]!;
    const listed = w.sync.waiting();
    expect(listed.length).toBe(1);
    if (region.id) {
      // A suggestion holds it: answering the suggestion is the way to resolve it.
      expect(await reject(st.docId, region.id)).toBe(true);
    } else {
      expect(region.comment).toBeTruthy();
      const comments = await client.comments(st.docId);
      expect(comments.find((c) => c.id === region.comment)?.text).toContain('Bravo line changed by agent.');
      expect((await call('POST', '/api/docs/' + st.docId + '/comments/' + region.comment + '/resolve', { resolved: true })).status).toBe(200);
    }
    await w.sync.syncNote(st);
    expect(st.regions).toEqual([]);
    expect(w.read(rel)).toContain('Bravo line changed by her.');
    expect(await w.sync.inStep(st)).toBe(true);
  });
});

describe('notes that move, go or come back', () => {
  it('a rename or a move re-attaches by id; a note moved out or deleted on either side is told and never brought back', async () => {
    const w = await world(8);
    const n0 = (await client.listDocs()).length;
    const [a, b, c, d, e, f2] = w.rels;
    // G: renamed in moss: its folder, file, title line and meta.json title.
    {
      const st = stOf(w, a!);
      const dir = dirname(a!);
      const oldTitle = basename(a!, '.md');
      const nt = oldTitle + ' renamed';
      const nd = join(dirname(dir), nt);
      renameSync(join(w.root, dir), join(w.root, nd));
      renameSync(join(w.root, nd, oldTitle + '.md'), join(w.root, nd, nt + '.md'));
      const rel = join(nd, nt + '.md');
      w.write(rel, w.read(rel).replace('# ' + oldTitle, '# ' + nt));
      await w.sync.round();
      expect(st.rel).toBe(rel);
      expect((await client.listDocs()).find((x) => x.id === st.docId)?.title, 'the title follows').toBe(nt);
      await herReplace(st.docId, (await serverText(st.docId)).split('\n').find((l) => /^[A-Z][a-z]+ [a-z]{4,}/.test(l))!.split(' ')[0]!, 'Renamedtok');
      await w.sync.round();
      expect(w.read(rel)).toContain('Renamedtok');
      expect(existsSync(join(w.root, a!))).toBe(false);
    }
    // H: moved to another folder.
    {
      const st = stOf(w, b!);
      const nd = join('Moved Here', dirname(b!));
      mkdirSync(join(w.root, dirname(nd)), { recursive: true });
      renameSync(join(w.root, dirname(b!)), join(w.root, nd));
      await w.sync.round();
      expect(st.rel).toBe(join(nd, basename(b!)));
    }
    // M and L: moved out of the folder, or deleted, on the Mac: told; the copy in the app is kept.
    for (const rel of [c!, d!]) {
      const st = stOf(w, rel);
      cpSync(join(w.root, dirname(rel)), join(scratch, 'out-' + st.docId), { recursive: true });
      rmSync(join(w.root, dirname(rel)), { recursive: true });
      await w.sync.round();
      await w.sync.round();
      expect(st.gone).toBeTruthy();
      expect(w.sync.notices.some((x) => x.docId === st.docId && x.kind === 'deleted')).toBe(true);
      expect(await serverText(st.docId), 'the copy in the app is kept').toBeTruthy();
      expect(existsSync(join(w.root, rel)), 'never brought back').toBe(false);
    }
    // L: deleted from the app: told; the file is kept.
    {
      const st = stOf(w, e!);
      const before = w.read(e!);
      expect((await call('DELETE', '/api/docs/' + st.docId)).status).toBe(200);
      await w.sync.round();
      expect(st.gone).toBeTruthy();
      expect(w.read(e!)).toBe(before);
      await w.sync.round();
      expect((await client.listDocs()).some((x) => x.id === st.docId), 'not brought back').toBe(false);
    }
    // O: today's moss opens and views a note: it rewrites meta.json and layout.json, never the text.
    {
      const st = stOf(w, f2!);
      const before = w.read(f2!);
      const S0 = await serverText(st.docId);
      const mp = join(w.root, dirname(f2!), 'meta.json');
      const meta = JSON.parse(readFileSync(mp, 'utf8')) as Record<string, unknown>;
      writeFileSync(mp, JSON.stringify({ ...meta, updatedAt: Number(meta.updatedAt ?? 0) + 60, lastOpenedAt: Date.now() }));
      writeFileSync(join(w.root, dirname(f2!), 'layout.json'), JSON.stringify({ scroll: 10 }));
      const marks = w.sync.notices.length;
      await w.sync.round();
      expect(w.read(f2!)).toBe(before);
      expect(await serverText(st.docId)).toBe(S0);
      expect(w.sync.notices.slice(marks).filter((x) => x.docId === st.docId)).toEqual([]);
    }
    expect((await client.listDocs()).length, 'no second copies').toBe(n0 - 1);
  }, 120_000);

  it('lost state re-attaches every note by id with no second copy; a file changed meanwhile is kept both ways by passage', async () => {
    const w = await world(4);
    const [a, b] = w.rels;
    const n0 = (await client.listDocs()).length;
    const changed = w.read(a!).replace(/\b(\w{5,})\./, '$1 agenttok1.');
    w.write(a!, changed);
    rmSync(w.stateDir, { recursive: true, force: true });
    const sync = new NotesSync({ root: w.root, stateDir: w.stateDir, known: idsFor(w.stateDir), remote: restRemote(client), listInApp: false });
    await sync.round();
    expect((await client.listDocs()).length).toBe(n0);
    const stA = sync.noteOf(a!)!;
    expect(w.read(a!)).toBe(changed);
    expect(stA.regions.length + (await openCount(stA.docId))).toBeGreaterThan(0);
    // The rest keeps syncing.
    const stB = sync.noteOf(b!)!;
    const line = (await serverText(stB.docId)).split('\n').find((l) => /^[A-Z][a-z]+ [a-z]{4,}/.test(l))!;
    await herReplace(stB.docId, line, line.replace(/ [a-z]{4,}/, ' prototok2'));
    await sync.syncNote(stB);
    expect(w.read(b!)).toContain('prototok2');
  });

  it('a folder restored from a backup makes every change in it a put-back: her words stay', async () => {
    const w = await handmade({ Restored: lines('Alpha basil cedar delta ember fable.', '', 'Garnet harbor indigo juniper kestrel.', '', 'Lumen meadow nectar orchid.') });
    const rel = w.rels[0]!;
    const st = stOf(w, rel);
    const old = w.read(rel);
    await herReplace(st.docId, 'harbor', 'hertok1');
    await w.sync.syncNote(st);
    const W1 = w.read(rel);
    w.write(rel, old.replace('Alpha basil cedar delta ember fable.\n\n', ''), Date.now() - 86_400_000);
    await w.sync.syncNote(st);
    expect(w.read(rel), 'her words and the removed line stay').toBe(W1);
    expect(await serverText(st.docId)).toBe(await conv(W1));
    expect(await openCount(st.docId)).toBeGreaterThan(0);
  });
});

describe('what waits for her, as suggestions (phase C)', () => {
  it('a removal of her new item waits as one suggestion through repeat saves and edits around it, then her answer', async () => {
    const w = await world(10);
    const t: Tally = {};
    const r = rng(7);
    let tok = 0;
    const token = (p: string) => p + 'tok' + tok++;
    let k = 0;
    for (const rel of w.rels) {
      const st = stOf(w, rel);
      if (st.regions.length) continue;
      const her = pickOp(w.read(rel), 'item', r, token('her'));
      if (!her) continue;
      const item = her.lines![0]!;
      if (!(await herPush(st.docId, await conv(applyOp(w.read(rel), her)!)))) continue;
      await w.sync.syncNote(st);
      const without = w.read(rel).split('\n').filter((l) => l !== item).join('\n');
      const other = pickOp(without, 'word', r, token('agent'), new Set([her.anchor]));
      if (!other) continue;
      w.write(rel, applyOp(without, other)!);
      await w.sync.syncNote(st);
      const W1 = await working(st.docId);
      const ok1 = st.putbacks.length === 1 && (await openCount(st.docId)) === 1 && w.read(rel).includes(item) && w.read(rel).includes(other.to!) && (await serverText(st.docId)).includes(item) && !W1.includes(item.trim());
      add(t, 'C1 an agent removes her new item and edits another line', ok1 ? 'kept; one suggestion' : 'FAIL');
      if (!ok1) continue;
      for (let i = 0; i < 2; i++) await w.sync.syncNote(st);
      w.write(rel, w.read(rel).split('\n').filter((l) => l !== item).join('\n'));
      await w.sync.syncNote(st);
      await w.sync.syncNote(st);
      add(t, 'C2 the agent removes it again', (await openCount(st.docId)) === 1 && w.read(rel).includes(item) ? 'still one suggestion' : 'FAIL');
      const o2 = pickOp(w.read(rel), 'word', r, token('agentb'), new Set([her.anchor, item]));
      if (o2) {
        w.write(rel, applyOp(w.read(rel), o2)!);
        await w.sync.syncNote(st);
        add(t, 'C3 an agent edits elsewhere while it waits', (await serverText(st.docId)).includes(o2.to!) && (await openCount(st.docId)) === 1 ? 'went through' : 'FAIL');
      }
      const o3 = pickOp(await serverText(st.docId), 'word', r, token('bbb'), new Set([her.anchor, item]));
      if (o3) {
        const next = applyOp(await serverText(st.docId), o3);
        if (next && (await herPush(st.docId, next))) {
          await w.sync.syncNote(st);
          add(t, 'C3 she edits elsewhere while it waits', w.read(rel).includes(o3.to!) && (await openCount(st.docId)) === 1 ? 'written to the file' : 'FAIL');
        }
      }
      const answer = ['accept', 'reject', 'never'][k++ % 3];
      const id = st.putbacks[0]?.id;
      if (!id) {
        add(t, 'C5', 'FAIL no suggestion');
        continue;
      }
      if (answer === 'accept') {
        const ok = await accept(st.docId, id);
        await w.sync.syncNote(st);
        add(t, 'C5 she accepts the removal', ok && !(await serverText(st.docId)).includes(item.trim()) && !w.read(rel).includes(item) && (await w.sync.inStep(st)) ? 'gone from both; in step' : 'FAIL');
      } else if (answer === 'reject') {
        await reject(st.docId, id);
        await w.sync.syncNote(st);
        add(t, 'C5 she rejects it', w.read(rel).includes(item) && (await serverText(st.docId)).includes(item) && (await w.sync.inStep(st)) ? 'stays on both; in step' : 'FAIL');
      } else {
        for (let i = 0; i < 3; i++) {
          const a = pickOp(w.read(rel), 'word', r, token('a'), new Set([her.anchor, item]));
          if (a) {
            w.write(rel, applyOp(w.read(rel), a)!);
            await w.sync.syncNote(st);
          }
        }
        add(t, 'C5 she never answers', w.read(rel).includes(item) && (await openCount(st.docId)) === 1 && (await w.sync.inStep(st)) ? 'one suggestion; the rest in step' : 'FAIL');
      }
    }
    // C7: both change the same property: a suggestion cannot carry it, so it is listed.
    {
      const fm = await handmade({ Props: lines('Body line one stays.') });
      const rel = fm.rels[0]!;
      const st = stOf(fm, rel);
      const withFm = '---\nstatus: draft\n---\n' + fm.read(rel);
      fm.write(rel, withFm);
      await fm.sync.syncNote(st);
      await herReplace(st.docId, 'status: draft', 'status: bbfm');
      fm.write(rel, fm.read(rel).replace('status: draft', 'status: agentfm'));
      await fm.sync.syncNote(st);
      add(t, 'C7 both change the same property', st.regions.length === 1 && !st.regions[0]!.id ? 'each side keeps its own; listed' : 'FAIL');
    }
    console.log(JSON.stringify(t, null, 1));
    expect(fails(t)).toEqual([]);
    expect(t['C1 an agent removes her new item and edits another line']?.['kept; one suggestion'] ?? 0).toBeGreaterThan(2);
  }, 600_000);
});

describe('pictures before the words that use them', () => {
  // A 1x1 PNG, whole, so the server's sniffing takes it.
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

  /** A client that records each push and upload in order, and can answer the next uploads "too many uploads". */
  function recording() {
    const events: { kind: 'push' | 'upload'; text?: string; name?: string }[] = [];
    const limit = { next: 0 };
    const recorded = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (init?.method === 'POST' && url.pathname.endsWith('/assets')) {
        if (limit.next > 0) {
          limit.next -= 1;
          return Response.json({ error: 'rate-limited', message: 'Too many uploads. Wait a minute and try again.' }, { status: 429, headers: { 'retry-after': '2' } });
        }
        events.push({ kind: 'upload', name: url.searchParams.get('filename') ?? '' });
        // A real fetch sends the length of a byte body; a Request made here does not.
        const headers = new Headers(init.headers);
        headers.set('content-length', String((init.body as Uint8Array).byteLength));
        return fetchImpl(input, { ...init, headers });
      }
      if (init?.method === 'POST' && url.pathname.endsWith('/push')) events.push({ kind: 'push', text: (JSON.parse(String(init.body)) as { newText: string }).newText });
      return fetchImpl(input, init);
    }) as typeof fetch;
    return { events, limit, api: createApi({ serverUrl: BASE, token: agentKey, fetchImpl: recorded }) };
  }

  const body = 'Alpha basil cedar delta ember fable.\n\nBravo garden harbor island jetty kettle.\n';

  async function saved(title: string) {
    const w = await handmade({ [title]: body });
    const rel = w.rels[0]!;
    const st = stOf(w, rel);
    const r = recording();
    const waits: number[] = [];
    const sync = new NotesSync({ root: w.root, stateDir: w.stateDir, known: idsFor(w.stateDir), remote: restRemote(r.api) });
    const service = new NotesService({ sync, client: r.api, hook: async () => {}, sleep: async (ms) => { waits.push(ms); } });
    mkdirSync(join(w.root, dirname(rel), 'assets'), { recursive: true });
    writeFileSync(join(w.root, dirname(rel), 'assets', 'fresh.png'), PNG);
    // One save: a new line with a new picture, and an edit elsewhere.
    w.write(rel, w.read(rel).replace('Alpha basil', 'Alpha sage basil').replace('kettle.\n', 'kettle.\n\nLook: ![](assets/fresh.png)\n'));
    return { w, rel, st: sync.noteOf(rel) ?? st, sync, service, ...r, waits };
  }

  it('in a note already on the server, the picture goes up first, then the line that uses it', async () => {
    const { w, rel, sync, service, events } = await saved('Picture First');
    await service.one(sync.noteOf(rel)!);
    const up = events.findIndex((e) => e.kind === 'upload' && e.name === 'fresh.png');
    const line = events.findIndex((e) => e.kind === 'push' && e.text!.includes('fresh.png'));
    expect(up).toBeGreaterThanOrEqual(0);
    expect(line).toBeGreaterThan(up);
    const server = await serverText(sync.noteOf(rel)!.docId);
    expect(server).toContain('Alpha sage basil');
    expect(server).toContain('fresh.png');
    expect(w.read(rel)).toContain('Look: ![](assets/fresh.png)');
    expect(sync.notices).toEqual([]);
  });

  it('a picture that must wait for the upload limit holds its line; the rest of the save goes up at once', async () => {
    const { w, rel, sync, service, events, limit, waits } = await saved('Picture Waits');
    // Refused at the first try, which holds the line, and once more while the service waits for it.
    limit.next = 2;
    await service.one(sync.noteOf(rel)!);
    const pushes = events.filter((e) => e.kind === 'push');
    const first = events.findIndex((e) => e.kind === 'push');
    const up = events.findIndex((e) => e.kind === 'upload' && e.name === 'fresh.png');
    const line = events.findIndex((e) => e.kind === 'push' && e.text!.includes('fresh.png'));
    expect(pushes[0]!.text).toContain('Alpha sage basil');
    expect(pushes[0]!.text).not.toContain('fresh.png');
    expect(first).toBeLessThan(up);
    expect(line).toBeGreaterThan(up);
    expect(waits).toEqual([2000]);
    const docId = sync.noteOf(rel)!.docId;
    const server = await serverText(docId);
    expect(server).toContain('Alpha sage basil');
    expect(server).toContain('fresh.png');
    expect(w.read(rel), 'the file is never stripped of the line').toContain('Look: ![](assets/fresh.png)');
    expect(sync.waiting()).toEqual([]);
    expect(sync.notices).toEqual([]);
    expect(await sync.inStep(sync.noteOf(rel)!)).toBe(true);
  });

  it('logs and records the first copy once every note and picture is in', async () => {
    const root = mkdtempSync(join(scratch, 'notes-'));
    const stateDir = mkdtempSync(join(scratch, 'state-'));
    for (const title of ['Copy One', 'Copy Two']) {
      mkdirSync(join(root, title, 'assets'), { recursive: true });
      writeFileSync(join(root, title, 'assets', 'p.png'), PNG);
      writeFileSync(join(root, title, title + '.md'), '# ' + title + '\n\n' + body + '\n![](assets/p.png)\n');
    }
    const r = recording();
    r.limit.next = 1;
    const log: string[] = [];
    const sync = new NotesSync({ root, stateDir, known: idsFor(stateDir), remote: restRemote(r.api) });
    const service = new NotesService({ sync, client: r.api, hook: async () => {}, log: (l) => log.push(l), sleep: async () => {} });
    await service.pass();
    expect(sync.notices).toEqual([]);
    expect(log.filter((l) => l.startsWith('first copy complete'))).toEqual([expect.stringMatching(/^first copy complete: 2 notes, 2 pictures, took \d+ s$/)]);
    expect(JSON.parse(readFileSync(join(stateDir, 'first-copy.json'), 'utf8'))).toMatchObject({ notes: 2, pictures: 2, waiting: 0 });
    // Created with the picture line in it, never stripped and added again.
    for (const e of r.events.filter((x) => x.kind === 'push')) expect(e.text).toContain('p.png');
    await service.pass(true);
    expect(log.filter((l) => l.startsWith('first copy complete'))).toHaveLength(1);
  });
});

describe('one folder, one writer', () => {
  it('refuses a folder that sync or watch use', () => {
    const root = mkdtempSync(join(scratch, 'ws-'));
    mkdirSync(join(root, '.moss-multi'));
    expect(() => checkFolder(root, join(scratch, 'elsewhere'))).toThrow(/sync workspace/);
  });
});
