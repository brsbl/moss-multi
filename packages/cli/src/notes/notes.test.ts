// The notes sync's pieces that need no server: one folder, one writer and no sharing with sync or watch; ids in
// moss's shape; the earlier versions; the line algebra's rule; and the passage write-back, against a stand-in converter.
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseMoss } from '../moss-format.ts';
import { createApi } from '../api.ts';
import { runCli } from '../program.ts';
import { checkFolder, ensureId, lockFolder, notesOwner, putBack, stateDirFor, Versions } from './folder.ts';
import { type Forced, type Known, merge3, putBacks } from './lines.ts';
import { NotesService } from './service-loop.ts';
import type { NoteState, NotesSync } from './service.ts';
import { writeBack } from './write-back.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-notes-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function cli(args: string[], env: Record<string, string>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { env: { MOSS_MULTI_SERVER: 'http://127.0.0.1:9', MOSS_MULTI_API_KEY: 'mm_sk_' + 'c'.repeat(64), ...env }, cwd: () => dir, stdout: (c) => out.push(String(c)), stderr: (l) => err.push(l), fetchImpl: (async () => { throw new Error('no server here'); }) as never });
  return { code, out: out.join(''), err: err.join('\n') };
}

describe('one folder, one writer', () => {
  it('sync, watch and init refuse a folder the notes sync owns, or one inside it', async () => {
    const folder = join(dir, 'notes');
    mkdirSync(join(folder, 'inner'), { recursive: true });
    const env = { MOSS_MULTI_NOTES_STATE: join(dir, 'state') };
    const lock = lockFolder(stateDirFor(env, folder), folder);
    expect(notesOwner(env, join(folder, 'inner'))).toBe(folder);
    mkdirSync(join(folder, '.moss-multi'));
    for (const args of [['sync', folder], ['watch', folder], ['sync', join(folder, 'inner')]]) {
      const run = await cli(args, env);
      expect(run.code, args.join(' ')).toBe(1);
      expect(run.err).toMatch(/synced by .moss-multi notes./);
    }
    rmSync(join(folder, '.moss-multi'), { recursive: true });
    expect((await cli(['init', folder], env)).err).toMatch(/synced by .moss-multi notes./);
    lock.release();
  });

  it('the notes sync refuses a sync workspace at, above or inside its folder, and state kept inside the folder', async () => {
    const ws = join(dir, 'ws');
    mkdirSync(join(ws, 'notes', 'deep', '.moss-multi'), { recursive: true });
    expect(() => checkFolder(join(ws, 'notes'), join(dir, 'state'))).toThrow(/sync workspace inside/);
    mkdirSync(join(ws, '.moss-multi'));
    expect(() => checkFolder(join(ws, 'notes'), join(dir, 'state'))).toThrow(/is a sync workspace/);
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    expect(() => checkFolder(plain, join(plain, 'state'))).toThrow(/outside the notes folder/);
    const run = await cli(['notes', 'sync', join(ws, 'notes')], { MOSS_MULTI_NOTES_STATE: join(dir, 'state') });
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/sync workspace/);
  });

  it('a second writer is refused; a lock whose process is gone is broken', () => {
    const state = join(dir, 'state');
    const lock = lockFolder(state, dir);
    expect(() => lockFolder(state, dir)).toThrow(/another notes sync/);
    lock.release();
    writeFileSync(join(state, 'lock'), JSON.stringify({ pid: 2 ** 22 + 12345, host: hostname() }));
    const again = lockFolder(state, dir);
    again.release();
  });
});

describe('ids and earlier versions', () => {
  it('a note without meta.json gets one in moss\'s shape; a note with one keeps it', () => {
    mkdirSync(join(dir, 'Garden'));
    writeFileSync(join(dir, 'Garden', 'Garden.md'), '# Garden\n\nBeans.\n');
    const id = ensureId(dir, 'Garden/Garden.md')!;
    const meta = JSON.parse(readFileSync(join(dir, 'Garden', 'meta.json'), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(meta).sort()).toEqual(['createdAt', 'id', 'title', 'updatedAt']);
    expect(meta).toMatchObject({ id, title: 'Garden' });
    expect(ensureId(dir, 'Garden/Garden.md')).toBe(id);
  });

  it('keeps each earlier version once, in order', () => {
    const v = new Versions(join(dir, 'state'));
    expect(v.save('n', 'one')).toBe(1);
    expect(v.save('n', 'one')).toBe(1);
    expect(v.save('n', 'two')).toBe(2);
    expect(v.list('n')).toEqual([1, 2]);
    expect(v.read('n', 1)).toBe('one');
  });
});

const known = (...servers: string[]): Known[] => servers.map((server, i) => ({ file: server, server, from: i === 0 ? 'adopt' : 'server' }));

describe('the rule', () => {
  it('an old save that puts back her edit and also changes the line after it still keeps her words', () => {
    const S0 = ['- [x] Raven falcon meadow garnet.', '', 'Compass canyon linen orchard raven cedar ridge saffron.', '', 'Falcon umber silver tundra walnut falcon fable pebble sorrel compass delta fable copper.', ''].join('\n');
    const S1 = S0 + '\nPlover agtone marrow cobble iris.\n';
    const S2 = S1.replace('saffron.', 'saffron. herword');
    // The old save: the text before both, with a word of the agent's on the next line. The diff pairs her line with it.
    const X = S0.replace('copper.', 'copper. agttwo');
    const history: Known[] = [{ file: S0, server: S0, from: 'adopt' }, { file: S1, server: S1, from: 'file' }, { file: S2, server: S2, from: 'server' }];
    const forced = putBacks(history, S2, X) as Forced[];
    const { M } = merge3(S2, S2, X, forced);
    expect(M).toContain('saffron. herword');
    expect(M).toContain('Plover agtone');
  });

  const P = ['Alpha one.', '', 'Bravo two.', '', 'Charlie three.'].join('\n');
  const Q = ['Alpha one.', '', 'Her new line.', '', 'Bravo two.', '', 'Charlie three.'].join('\n');

  it('a save that drops her new line puts it back: her line stays, the drop is decided by her; the rest goes through', () => {
    const X = ['Alpha one, edited.', '', 'Bravo two.', '', 'Charlie three.'].join('\n');
    const forced = putBacks(known(P, Q), Q, X) as Forced[];
    expect(forced.length).toBeGreaterThan(0);
    const { M, groups } = merge3(Q, Q, X, forced);
    expect(M).toContain('Her new line.');
    expect(M).toContain('Alpha one, edited.');
    expect(groups.length).toBe(1);
  });

  it('a move is not a removal, and an edit of the latest file is ordinary', () => {
    const moved = ['Alpha one.', '', 'Bravo two.', '', 'Charlie three.', '', 'Her new line.'].join('\n');
    expect(putBacks(known(P, Q), Q, moved)).toEqual([]);
    const reworded = Q.replace('Her new line.', 'Her new line, reworded.');
    expect(putBacks(known(P, Q), Q, reworded)).toEqual([]);
    expect(merge3(Q, Q, reworded).M).toBe(reworded);
  });

  it('both changing the same line is a clash: the server keeps its own and the file\'s version is a group', () => {
    const S = Q.replace('Bravo two.', 'Bravo by her.');
    const X = Q.replace('Bravo two.', 'Bravo by agent.');
    const { M, groups } = merge3(Q, S, X);
    expect(M).toBe(S);
    expect(groups).toEqual([expect.objectContaining({ kind: 'clash', t: ['Bravo by agent.'] })]);
  });
});

describe('the passage write-back', () => {
  /** Stands in for the server: the title line and the comment markers are not in its text. */
  const convert = async (file: string) => parseMoss(file).clean;

  it('writes only the passage the server changed, keeping the title line, other bytes and comment markers on their words', async () => {
    const F = '# Note\n\nAlpha %%m:c1:start%%one two%%m:c1:end%% three.\n\nBravo   spaced   line.\n';
    const S0 = await convert(F);
    const S1 = S0.replace('three', 'four');
    const wb = await writeBack(F, S0, S1, true, convert);
    expect(wb).toEqual({ ok: true, file: '# Note\n\nAlpha %%m:c1:start%%one two%%m:c1:end%% four.\n\nBravo   spaced   line.\n' });
  });

  it('writes an edit to a line right above a table, when the server has a blank line there and her export does not', async () => {
    const F = '# Note\n\nIntro %%m:c1:start%%line%%m:c1:end%% here.\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nLast line.\n';
    const S0 = 'Intro line here.\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nLast line.\n';
    const S1 = 'Intro line here, hers.\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nLast line.\n';
    // The server's converter puts the blank line back before a table.
    const spelled = async (file: string) => (await convert(file)).replace(/^([^|\n].*)\n(\| )/m, '$1\n\n$2');
    expect(await writeBack(F, S0, S1, true, spelled)).toEqual({ ok: true, file: '# Note\n\nIntro %%m:c1:start%%line%%m:c1:end%% here, hers.\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nLast line.\n' });
  });

  it('writes into a passage with old-style comment markers, and they stay on their words', async () => {
    const F = '# Note\n\nBeans {%c:c1%}in April{%/c%} and peas.\n\nLast line.\n';
    const S0 = await convert(F);
    const S1 = S0.replace('and peas', 'and herwren peas');
    expect(await writeBack(F, S0, S1, true, convert)).toEqual({ ok: true, file: '# Note\n\nBeans {%c:c1%}in April{%/c%} and herwren peas.\n\nLast line.\n' });
  });

  it('refuses a write-back that would not come back the same, and the planted faults skip the checks', async () => {
    const F = '# Note\n\nAlpha one.\n\nBravo two.\n';
    const S0 = await convert(F);
    const S1 = S0.replace('Alpha one.', 'Alpha uno.');
    const wrong = async (file: string) => (await convert(file)) + 'x';
    expect((await writeBack(F, S0, S1, true, wrong)).ok).toBe(false);
    const extra = await writeBack(F, S0, S1, true, convert, 'extra-line');
    expect(extra.ok && extra.file).not.toBe('# Note\n\nAlpha uno.\n\nBravo two.\n');
  });
});

describe('pictures and the upload limit', () => {
  /** A server that answers every third upload "too many uploads" with a retry-after, and refuses big.png as too large. */
  function server() {
    const held = new Map<string, number>();
    const seen = { uploads: 0, refused: 0 };
    const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const named = /\/assets\/([^/]+)$/.exec(url.pathname);
      if (named && init.method === 'HEAD') return new Response(null, held.has(decodeURIComponent(named[1]!)) ? { status: 200, headers: { etag: '""' } } : { status: 404 });
      if (url.pathname.endsWith('/assets') && init.method === 'POST') {
        const name = url.searchParams.get('filename')!;
        seen.uploads += 1;
        if (name === 'big.png') return Response.json({ error: 'too-large', message: 'Images can be at most 10 MB' }, { status: 413 });
        if (seen.uploads % 3 === 0) {
          seen.refused += 1;
          return Response.json({ error: 'rate-limited', message: 'Too many uploads. Wait a minute and try again.' }, { status: 429, headers: { 'retry-after': '7' } });
        }
        held.set(name, (held.get(name) ?? 0) + 1);
        return Response.json({ filename: name });
      }
      return new Response('not here', { status: 404 });
    }) as typeof fetch;
    return { held, seen, client: createApi({ serverUrl: 'http://notes.invalid', token: 'mm_sk_' + 'd'.repeat(64), fetchImpl, uploadRetries: 0 }) };
  }

  it('the first sync brings in every picture, waiting out each retry-after; only another refusal is listed, and the time is logged', async () => {
    const names = Array.from({ length: 12 }, (_, i) => 'pic ' + i + '.png');
    mkdirSync(join(dir, 'Pics', 'assets'), { recursive: true });
    for (const name of [...names, 'big.png']) writeFileSync(join(dir, 'Pics', 'assets', name), 'bytes of ' + name);
    writeFileSync(join(dir, 'Pics', 'Pics.md'), '# Pics\n\n' + [...names, 'big.png'].map((n) => '![](assets/' + encodeURIComponent(n) + ')').join('\n\n') + '\n');
    const st = { docId: 'doc-1', rel: 'Pics/Pics.md', known: [], gone: false } as unknown as NoteState;
    const notices: { kind: string; message: string }[] = [];
    mkdirSync(join(dir, 'state'));
    const sync = {
      root: dir, stateDir: join(dir, 'state'), notices, copied: true, checkConfirmed: () => {}, ownsPath: () => true, unsynced: new Map(), retrying: new Set(), limited: new Map(), save: () => {}, notes: new Map([['doc-1', st]]),
      scan: () => ({ files: new Map([['doc-1', st.rel]]), twice: new Map(), complete: true }), read: (rel: string) => readFileSync(join(dir, rel), 'utf8'), waiting: () => st.mediaRefused ?? [],
      round: async () => [st], syncNote: async () => {}, notice: (_st: NoteState, kind: string, message: string) => notices.push({ kind, message }),
    } as unknown as NotesSync;
    const { held, seen, client } = server();
    const waits: number[] = [];
    const log: string[] = [];
    const service = new NotesService({ sync, client, log: (l) => log.push(l), sleep: async (ms) => { waits.push(ms); } });
    await service.pass();
    expect([...held.keys()].sort()).toEqual([...names].sort());
    expect([...held.values()].every((n) => n === 1), 'each picture sent once it is taken').toBe(true);
    expect(seen.refused).toBeGreaterThanOrEqual(4);
    expect(waits).toEqual(Array.from({ length: seen.refused }, () => 7000));
    expect(notices).toEqual([{ kind: 'media', message: expect.stringMatching(/at most 10 MB/) }]);
    expect(service.media.uploaded).toBe(12);
    expect(log).toEqual([
      expect.stringMatching(/^notes sync: 12 picture\(s\) in, the last [\d.]+ s after the start; \d+ wait\(s\) for the upload limit, \d+ s in all$/),
      expect.stringMatching(/^first copy complete: 1 notes, 12 pictures, took \d+ s; 1 waiting in the list$/),
    ]);
  });
});

describe('a file set aside goes back', () => {
  it('with no second name when a kept version shares it, and never over a file that appeared', () => {
    const at = mkdtempSync(join(tmpdir(), 'mm-putback-'));
    try {
      writeFileSync(join(at, 'aside'), 'Alpha one.\n');
      linkSync(join(at, 'aside'), join(at, 'kept'));
      putBack(join(at, 'aside'), join(at, 'note.md'));
      expect(readFileSync(join(at, 'note.md'), 'utf8')).toBe('Alpha one.\n');
      expect(lstatSync(join(at, 'note.md')).nlink).toBe(1);
      writeFileSync(join(at, 'other'), 'Bravo two.\n');
      expect(() => putBack(join(at, 'other'), join(at, 'note.md'))).toThrow();
      expect(readFileSync(join(at, 'note.md'), 'utf8')).toBe('Alpha one.\n');
    } finally {
      rmSync(at, { recursive: true, force: true });
    }
  });
});
