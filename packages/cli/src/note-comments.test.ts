// A note's comments both ways (note-comments.ts): her comments, replies, resolves and deletes reach comments.json and
// the markers; an agent's reach the server; nothing goes twice or loops; a thread whose words are gone stays, marked;
// a file edited during the pass is never overwritten.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Api, CommentRow } from './api.ts';
import { CliError } from './errors.ts';
import { markerTokens, parseMoss } from './moss-format.ts';
import { noteComments } from './note-comments.ts';
import { sha256Hex, writeConfined } from './workspace.ts';

const FILE = 'Coat/Coat.md';
const NOTE = '# Coat\n\nThe %%m:c1:start%%collar%%m:c1:end%% is wide, and the heel is high. The heel stays.\n';
const T = 1_700_000_000;

/** A server holding one note's body and comments; a thread is placed by its quote's first occurrence after \`from\`. */
function fakeServer(body: string) {
  const rows = new Map<string, CommentRow & { from: number }>();
  const calls: string[] = [];
  const add = (id: string, text: string, extra: Partial<CommentRow> & { from?: number } = {}) => rows.set(id, {
    id, parentId: null, author: { id: 'ada', name: 'Ada', type: 'user' }, text, quote: null, status: null, resolved: false,
    createdAt: T * 1000, updatedAt: T * 1000, source: 'user', resolvedAt: null, resolvedBy: null, from: 0, ...extra,
  });
  const marked = () => {
    const inserts: [number, string][] = [];
    for (const row of rows.values()) {
      if (row.parentId !== null || row.status !== 'anchored' || !row.quote) continue;
      const at = body.indexOf(row.quote, row.from);
      inserts.push([at, '%%m:' + row.id + ':start%%'], [at + row.quote.length, '%%m:' + row.id + ':end%%']);
    }
    let out = body;
    for (const [at, token] of inserts.sort((a, b) => b[0] - a[0])) out = out.slice(0, at) + token + out.slice(at);
    return out;
  };
  const client = {
    commentsView: async (_id: string, markers = false) => {
      calls.push('list' + (markers ? '+markers' : ''));
      const comments = [...rows.values()].map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'from')) as unknown as CommentRow);
      return { comments, contentHash: sha256Hex(body), ...(markers ? { marked: marked() } : {}) };
    },
    importComments: async (_id: string, input: { comments: Record<string, Record<string, unknown>>; markdown?: string }) => {
      calls.push('import ' + Object.keys(input.comments).join(','));
      const tokens = input.markdown ? markerTokens(input.markdown, false) : { clean: '', tokens: [] };
      const done: string[] = [];
      for (const [id, entry] of Object.entries(input.comments)) {
        const parentId = typeof entry.parentId === 'string' ? entry.parentId : null;
        const open = tokens.tokens.find((token) => token.open && token.ids.includes(id));
        const close = tokens.tokens.find((token) => !token.open && token.ids.includes(id));
        if (!parentId && !(open && close && tokens.clean === body)) continue;
        add(id, entry.text as string, {
          parentId, author: { id: 'key', name: 'Agents', type: 'agent' }, source: 'agent',
          ...(parentId ? {} : { quote: body.slice(open!.at, close!.at), status: 'anchored' as const, from: open!.at }),
        });
        done.push(id);
      }
      return done;
    },
    resolveComment: async (_id: string, commentId: string, resolved: boolean) => {
      calls.push('resolve ' + commentId);
      Object.assign(rows.get(commentId)!, { resolved, resolvedAt: resolved ? Date.now() : null, resolvedBy: resolved ? 'external' : null });
      return { comment: { id: commentId, resolved } };
    },
    editComment: async (_id: string, commentId: string, text: string) => {
      calls.push('edit ' + commentId);
      rows.get(commentId)!.text = text;
      return { comment: { id: commentId } };
    },
  };
  return { client: client as unknown as Api, rows, calls, add, setBody: (next: string) => { body = next; } };
}

let dir: string;
let root: string;
let server: ReturnType<typeof fakeServer>;
const sidecar = () => JSON.parse(readFileSync(join(root, 'Coat/comments.json'), 'utf8')) as Record<string, Record<string, unknown>>;
const note = () => readFileSync(join(root, FILE), 'utf8');
const writeNote = (rel: string, bytes: Uint8Array, expectHash: string) => {
  try {
    writeConfined(root, rel, bytes, expectHash);
    return true;
  } catch {
    return false;
  }
};
const pass = () => noteComments({ root, client: server.client, stateDir: join(dir, 'state'), writeNote }, 'doc-1', FILE);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-comments-'));
  root = join(dir, 'notes');
  mkdirSync(join(root, 'Coat'), { recursive: true });
  writeFileSync(join(root, FILE), NOTE);
  writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({ c1: { text: 'Too wide?', createdAt: T, updatedAt: T, source: 'user' } }));
  server = fakeServer(parseMoss(NOTE).clean);
  server.add('c1', 'Too wide?', { quote: 'collar', status: 'anchored' });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('a note\'s comments both ways @p:agt-2', () => {
  it('brings her thread, reply and resolve down in moss\'s form, markers on the right words, and only once', async () => {
    const at = parseMoss(NOTE).clean.indexOf('heel', parseMoss(NOTE).clean.indexOf('heel') + 1);
    server.add('h1', 'Lower it?', { quote: 'heel', status: 'anchored', from: at });
    server.add('h1r', 'See the photo.', { parentId: 'h1' });
    Object.assign(server.rows.get('c1')!, { resolved: true, resolvedAt: (T + 60) * 1000, resolvedBy: 'user' });
    await pass();
    const local = sidecar();
    expect(local.h1).toMatchObject({ text: 'Lower it?', source: 'user', createdAt: T });
    expect(local.h1r).toMatchObject({ parentId: 'h1' });
    expect(local.c1).toMatchObject({ resolvedAt: T + 60, resolvedBy: 'user' });
    expect(note()).toBe('# Coat\n\nThe %%m:c1:start%%collar%%m:c1:end%% is wide, and the heel is high. The %%m:h1:start%%heel%%m:h1:end%% stays.\n');
    // Today's Moss writes comments.json compact with sorted ids; that form is kept.
    expect(readFileSync(join(root, 'Coat/comments.json'), 'utf8')).toBe(JSON.stringify(Object.fromEntries(Object.entries(local).sort(([a], [b]) => (a < b ? -1 : 1)))));
    const [text, json] = [note(), readFileSync(join(root, 'Coat/comments.json'), 'utf8')];
    server.calls.length = 0;
    expect((await pass()).results).toEqual([]);
    expect([note(), readFileSync(join(root, 'Coat/comments.json'), 'utf8')]).toEqual([text, json]);
    expect(server.calls).toEqual(['list']);
  });

  it('sends an agent\'s thread, reply and resolve once, and they never come back as changes', async () => {
    writeFileSync(join(root, FILE), NOTE.replace('the heel is high', 'the %%m:a1:start%%heel is high%%m:a1:end%%'));
    writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({
      c1: { text: 'Too wide?', createdAt: T, updatedAt: T, source: 'user', resolvedAt: T + 9, resolvedBy: 'agent' },
      a1: { text: 'Fixed by the palette.', createdAt: T + 1, updatedAt: T + 1, source: 'agent' },
      a2: { text: 'Narrowed it.', createdAt: T + 2, updatedAt: T + 2, source: 'agent', parentId: 'c1' },
    }, null, 2));
    await pass();
    expect(server.rows.get('a1')).toMatchObject({ quote: 'heel is high', author: { type: 'agent' } });
    expect(server.rows.get('a2')).toMatchObject({ parentId: 'c1' });
    expect(server.rows.get('c1')?.resolved).toBe(true);
    const json = readFileSync(join(root, 'Coat/comments.json'), 'utf8');
    server.calls.length = 0;
    await pass();
    expect(server.calls).toEqual(['list']);
    expect(readFileSync(join(root, 'Coat/comments.json'), 'utf8')).toBe(json);
  });

  it('keeps a thread whose words are gone, marked detached with its words, and drops what she deleted', async () => {
    server.add('h1', 'Lower it?', { quote: 'heel', status: 'anchored' });
    await pass();
    expect(note()).toContain('%%m:h1:start%%heel%%m:h1:end%%');
    Object.assign(server.rows.get('h1')!, { status: 'orphaned' });
    server.rows.delete('c1');
    await pass();
    expect(sidecar().h1).toMatchObject({ text: 'Lower it?', detached: true, quote: 'heel' });
    expect(sidecar().c1).toBeUndefined();
    expect(note()).toBe(NOTE.replace(/%%m:c1:(?:start|end)%%/g, ''));
  });

  it('waits rather than overwrite a comments.json or note an agent writes during the pass', async () => {
    server.add('h1', 'Lower it?', { quote: 'heel', status: 'anchored' });
    const view = server.client.commentsView;
    const racing = { ...server.client, commentsView: async (id: string, markers?: boolean) => {
      const answer = await view(id, markers);
      writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({ ...sidecar(), mine: { text: 'Mine.', createdAt: T, updatedAt: T, source: 'agent', parentId: 'c1' } }));
      return answer;
    } } as Api;
    await noteComments({ root, client: racing, stateDir: join(dir, 'state'), writeNote }, 'doc-1', FILE);
    expect(sidecar().mine).toMatchObject({ text: 'Mine.' });
    await pass();
    expect(sidecar().h1).toMatchObject({ text: 'Lower it?' });
    expect(server.rows.get('mine')).toMatchObject({ parentId: 'c1' });
  });

  it('places no markers while the file\'s body is not the doc\'s, and the thread waits for them', async () => {
    server.add('h1', 'Lower it?', { quote: 'heel', status: 'anchored' });
    server.setBody(parseMoss(NOTE).clean + 'More.\n');
    await pass();
    expect(sidecar().h1).toBeUndefined();
    expect(note()).toBe(NOTE);
    server.setBody(parseMoss(NOTE).clean);
    await pass();
    expect(sidecar().h1).toMatchObject({ text: 'Lower it?' });
    expect(note()).toContain('%%m:h1:start%%heel%%m:h1:end%%');
  });
  it('keeps an agent\'s edit through a pass the server does not answer, and sends it on the next', async () => {
    await pass();
    writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({ c1: { text: 'Narrower, please.', createdAt: T, updatedAt: T + 5, source: 'user' } }));
    const down = { ...server.client, editComment: async () => {
      throw new CliError(1, 'the server did not answer', 503);
    } } as Api;
    await noteComments({ root, client: down, stateDir: join(dir, 'state'), writeNote }, 'doc-1', FILE);
    expect(sidecar().c1).toMatchObject({ text: 'Narrower, please.' });
    expect(server.rows.get('c1')?.text).toBe('Too wide?');
    await pass();
    expect(server.rows.get('c1')?.text).toBe('Narrower, please.');
    expect(sidecar().c1).toMatchObject({ text: 'Narrower, please.' });
  });

  it('brings a resolved thread down with its replies resolved too', async () => {
    server.add('r1', 'Shorter heel?', { quote: 'heel', status: 'anchored', resolved: true, resolvedAt: (T + 3) * 1000, resolvedBy: 'user' });
    server.add('r2', 'Done.', { parentId: 'r1', createdAt: (T + 4) * 1000, updatedAt: (T + 4) * 1000 });
    await pass();
    expect(sidecar().r1).toMatchObject({ resolvedAt: T + 3, resolvedBy: 'user' });
    expect(sidecar().r2).toMatchObject({ parentId: 'r1', resolvedAt: T + 3, resolvedBy: 'user' });
  });
  it('keeps the part of a picture a thread is on and the picture\'s label as the server lists them, and sends neither back', async () => {
    server.add('p1', 'This sleeve.', { quote: 'heel', status: 'anchored', area: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, pictureLabel: 'Coat photo' });
    await pass();
    expect(sidecar().p1).toMatchObject({ area: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, pictureLabel: 'Coat photo' });
    const json = readFileSync(join(root, 'Coat/comments.json'), 'utf8');
    server.calls.length = 0;
    await pass();
    expect(server.calls).toEqual(['list']);
    expect(readFileSync(join(root, 'Coat/comments.json'), 'utf8')).toBe(json);
  });
});
