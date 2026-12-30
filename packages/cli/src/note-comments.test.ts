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
const AGENT = { id: 'key', name: 'Agents', type: 'agent' as const };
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
    content: async () => new TextEncoder().encode(body),
    resolveComment: async (_id: string, commentId: string, resolved: boolean, from?: boolean) => {
      calls.push('resolve ' + commentId);
      const row = rows.get(commentId)!;
      if (from !== undefined && row.resolved !== from && row.resolved !== resolved) throw new CliError(1, 'the server refused the request (HTTP 409)', 409);
      Object.assign(row, { resolved, resolvedAt: resolved ? Date.now() : null, resolvedBy: resolved ? 'external' : null });
      return { comment: { id: commentId, resolved } };
    },
    editComment: async (_id: string, commentId: string, text: string, from?: string) => {
      calls.push('edit ' + commentId);
      const row = rows.get(commentId)!;
      if (row.author.type !== 'agent') throw new CliError(1, 'forbidden: not-author', 403);
      if (from !== undefined && row.text !== from && row.text !== text) throw new CliError(1, 'the server refused the request (HTTP 409)', 409);
      row.text = text;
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
    server.rows.get('c1')!.author = AGENT;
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
  it('keeps an agent\'s words on a comment she resolved meanwhile, and her resolve', async () => {
    server.rows.get('c1')!.author = AGENT;
    await pass();
    Object.assign(server.rows.get('c1')!, { resolved: true, resolvedAt: (T + 7) * 1000, resolvedBy: 'user' });
    writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({ c1: { text: 'Narrower now.', createdAt: T, updatedAt: T + 8, source: 'user' } }));
    await pass();
    expect(server.rows.get('c1')).toMatchObject({ text: 'Narrower now.', resolved: true });
    expect(sidecar().c1).toMatchObject({ text: 'Narrower now.', resolvedAt: T + 7 });
    server.calls.length = 0;
    await pass();
    expect(server.calls).toEqual(['list']);
  });

  it('keeps both when both sides changed a comment\'s words, and lists it', async () => {
    server.rows.get('c1')!.author = AGENT;
    await pass();
    server.rows.get('c1')!.text = 'Words from elsewhere.';
    writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({ c1: { text: 'Words from the file.', createdAt: T, updatedAt: T + 8, source: 'user' } }));
    const step = await pass();
    expect(step.results.some((result) => result.action === 'merged' && /both sides changed its words/.test(result.message ?? ''))).toBe(true);
    const kept = [...server.rows.values()].find((row) => row.text === 'Words from the file.')!;
    expect(kept).toMatchObject({ parentId: 'c1', author: { type: 'agent' } });
    expect(server.rows.get('c1')!.text).toBe('Words from elsewhere.');
    await pass();
    expect(sidecar().c1).toMatchObject({ text: 'Words from elsewhere.' });
    expect(sidecar()[kept.id]).toMatchObject({ text: 'Words from the file.', parentId: 'c1' });
    server.calls.length = 0;
    await pass();
    expect(server.calls).toEqual(['list']);
  });

  it('keeps an agent\'s words on her comment as its reply, since only she can change hers', async () => {
    await pass();
    writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({ c1: { text: 'Too wide, and too long.', createdAt: T, updatedAt: T + 8, source: 'user' } }));
    await pass();
    await pass();
    expect(server.rows.get('c1')!.text).toBe('Too wide?');
    expect(sidecar().c1).toMatchObject({ text: 'Too wide?' });
    expect(Object.values(sidecar()).some((entry) => entry.text === 'Too wide, and too long.' && entry.parentId === 'c1')).toBe(true);
  });

  it('syncs new threads both ways when the file and the doc differ only in a final newline', async () => {
    for (const [file, doc] of [[NOTE, parseMoss(NOTE).clean.replace(/\n$/, '')], [NOTE.replace(/\n$/, ''), parseMoss(NOTE).clean + '\n']] as const) {
      writeFileSync(join(root, FILE), file.replace('the heel is high', 'the %%m:a1:start%%heel is high%%m:a1:end%%'));
      writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({
        c1: { text: 'Too wide?', createdAt: T, updatedAt: T, source: 'user' },
        a1: { text: 'Lower it.', createdAt: T + 1, updatedAt: T + 1, source: 'agent' },
      }));
      server.rows.clear();
      rmSync(join(dir, 'state'), { recursive: true, force: true });
      server.setBody(doc);
      server.add('c1', 'Too wide?', { quote: 'collar', status: 'anchored' });
      server.add('h1', 'Keep it.', { quote: 'stays', status: 'anchored' });
      await pass();
      expect(server.rows.get('a1')).toMatchObject({ quote: 'heel is high' });
      expect(sidecar().h1).toMatchObject({ text: 'Keep it.' });
      expect(note()).toContain('%%m:h1:start%%stays%%m:h1:end%%');
      expect(note().endsWith('\n')).toBe(file.endsWith('\n'));
    }
  });

  it('keeps an agent edit beside words another writer changed after the listing, never over them', async () => {
    writeFileSync(join(root, FILE), NOTE.replace('the heel is high', 'the %%m:a1:start%%heel is high%%m:a1:end%%'));
    writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({
      c1: { text: 'Too wide?', createdAt: T, updatedAt: T, source: 'user' },
      a1: { text: 'Lower it.', createdAt: T + 1, updatedAt: T + 1, source: 'agent' },
    }));
    await pass();
    const now = sidecar();
    writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({ ...now, a1: { ...now.a1, text: 'Lower it a little.', updatedAt: T + 3 } }));
    const edit = server.client.editComment;
    const client = { ...server.client, editComment: async (...args: Parameters<Api['editComment']>) => {
      server.rows.get('a1')!.text = 'Lower it by an inch.';
      return edit(...args);
    } } as Api;
    await noteComments({ root, client, stateDir: join(dir, 'state'), writeNote }, 'doc-1', FILE);
    await pass();
    expect(server.rows.get('a1')?.text).toBe('Lower it by an inch.');
    expect([...server.rows.values()].filter((row) => row.parentId === 'a1').map((row) => row.text)).toEqual(['Lower it a little.']);
  });

  it('loses nothing when either side changes something at any point inside a pass', async () => {
    const points = ['commentsView', 'importComments', 'resolveComment', 'editComment', 'writeNote'] as const;
    for (const point of points) {
      for (const edit of ['file', 'note', 'server'] as const) {
        const label = edit + ' edit after ' + point;
        server = fakeServer(parseMoss(NOTE).clean);
        server.add('c1', 'Too wide?', { quote: 'collar', status: 'anchored' });
        rmSync(join(dir, 'state'), { recursive: true, force: true });
        writeFileSync(join(root, FILE), NOTE.replace('the heel is high', 'the %%m:a1:start%%heel is high%%m:a1:end%%'));
        writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({
          c1: { text: 'Too wide?', createdAt: T, updatedAt: T, source: 'user' },
          a1: { text: 'Lower it.', createdAt: T + 1, updatedAt: T + 1, source: 'agent' },
        }));
        await pass();
        // Changes waiting on both sides before the pass: hers on the server, the agent's in the file.
        Object.assign(server.rows.get('a1')!, { resolved: true, resolvedAt: (T + 2) * 1000, resolvedBy: 'user' });
        server.add('h1', 'Keep it.', { quote: 'stays', status: 'anchored' });
        const before = sidecar();
        writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({
          ...before,
          c1: { ...before.c1, resolvedAt: T + 3, resolvedBy: 'agent' },
          a1: { ...before.a1, text: 'Lower it a little.', updatedAt: T + 3 },
          n1: { text: 'On it.', createdAt: T + 3, updatedAt: T + 3, source: 'agent', parentId: 'c1' },
        }));
        let injected = false;
        const inject = () => {
          if (injected) return;
          injected = true;
          if (edit === 'file') {
            const now = sidecar();
            writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({
              ...now,
              a1: { ...now.a1, text: 'Lower it by an inch.', updatedAt: T + 4 },
              n2: { text: 'Late reply.', createdAt: T + 4, updatedAt: T + 4, source: 'agent', parentId: 'c1' },
            }));
          } else if (edit === 'note') {
            writeFileSync(join(root, FILE), note() + '\nLate words.\n');
          } else {
            server.rows.get('c1')!.text = 'Too wide? Yes.';
            server.add('h2', 'Why?', { quote: 'wide', status: 'anchored' });
          }
        };
        const client = Object.fromEntries(Object.entries(server.client).map(([name, call]) => [name, async (...args: unknown[]) => {
          const answer = await (call as (...a: unknown[]) => Promise<unknown>)(...args);
          if (name === point) inject();
          return answer;
        }])) as unknown as Api;
        const guarded = (rel: string, bytes: Uint8Array, expectHash: string) => {
          if (point === 'writeNote') inject();
          return writeNote(rel, bytes, expectHash);
        };
        await noteComments({ root, client, stateDir: join(dir, 'state'), writeNote: guarded }, 'doc-1', FILE);
        expect(injected, label + ': the point is reached').toBe(true);
        for (let i = 0; i < 3; i += 1) {
          server.setBody(parseMoss(note()).clean);
          await pass();
        }
        const local = sidecar();
        const rows = server.rows;
        const a1 = edit === 'file' ? 'Lower it by an inch.' : 'Lower it a little.';
        expect(rows.get('a1'), label).toMatchObject({ text: a1, resolved: true });
        expect(local.a1, label).toMatchObject({ text: a1, resolvedAt: T + 2 });
        expect(rows.get('c1'), label).toMatchObject({ resolved: true, text: edit === 'server' ? 'Too wide? Yes.' : 'Too wide?' });
        expect(local.c1, label).toMatchObject({ text: edit === 'server' ? 'Too wide? Yes.' : 'Too wide?' });
        expect(typeof local.c1!.resolvedAt, label).toBe('number');
        expect(rows.get('n1'), label).toMatchObject({ parentId: 'c1' });
        expect(local.h1, label).toMatchObject({ text: 'Keep it.' });
        expect(note(), label).toContain('%%m:h1:start%%stays%%m:h1:end%%');
        if (edit === 'file') expect(rows.get('n2'), label).toMatchObject({ parentId: 'c1' });
        if (edit === 'note') expect(note(), label).toContain('Late words.');
        if (edit === 'server') {
          expect(local.h2, label).toMatchObject({ text: 'Why?' });
          expect(note(), label).toContain('%%m:h2:start%%wide%%m:h2:end%%');
        }
        expect(new Set(Object.keys(local)), label).toEqual(new Set(rows.keys()));
        for (const id of markerTokens(note()).tokens.flatMap((token) => token.ids)) expect(local[id], label + ': ' + id).toBeDefined();
      }
    }
  });
  it('keeps and lists an agent\'s words on a comment she deleted meanwhile, and does not bring it back', async () => {
    await pass();
    writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({ c1: { text: 'Too wide, and too long.', createdAt: T, updatedAt: T + 8, source: 'user' } }));
    server.rows.delete('c1');
    const step = await pass();
    expect(step.results.some((result) => result.action === 'failed' && result.message?.includes('"Too wide, and too long."'))).toBe(true);
    expect(sidecar().c1).toMatchObject({ text: 'Too wide, and too long.', deleted: true });
    expect(note()).not.toContain('%%m:c1:');
    await pass();
    expect(server.rows.has('c1')).toBe(false);
    expect(sidecar().c1).toMatchObject({ text: 'Too wide, and too long.' });
  });

  it('keeps a conflicting edit again after the reply that kept it the first time was changed', async () => {
    await pass();
    const edit = (text: string) => writeFileSync(join(root, 'Coat/comments.json'), JSON.stringify({ ...sidecar(), c1: { ...sidecar().c1, text, updatedAt: T + 9 } }));
    edit('Too wide, and too long.');
    await pass();
    await pass();
    const first = [...server.rows.values()].find((row) => row.text === 'Too wide, and too long.')!;
    first.text = 'Only too long.';
    await pass();
    edit('Too wide, and too long.');
    await pass();
    await pass();
    const kept = [...server.rows.values()].filter((row) => row.parentId === 'c1').map((row) => row.text).sort();
    expect(kept).toEqual(['Only too long.', 'Too wide, and too long.']);
    expect(Object.values(sidecar()).filter((entry) => entry.parentId === 'c1').map((entry) => entry.text).sort()).toEqual(kept);
  });
});
