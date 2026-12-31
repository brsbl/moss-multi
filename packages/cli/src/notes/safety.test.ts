// Cases where words could be lost or the folder left unsafe, each with its own test: words inside one pass (a
// push that met her edit, a waiting passage revised, a save in the moment of a write, the same words elsewhere, a
// note moved and another made at its old path, a dropped picture, a custom state dir), and the folder's safety (links,
// a list confirmed before anything is sent, one note's failure, ids it did not make, undo).
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApi } from '../api.ts';
import { runCli } from '../program.ts';
import { metaId, readRegistered, registerDir, registerFolder, Versions } from './folder.ts';
import { merge3, putBacks, type Known } from './lines.ts';
import { MemoryServer } from './memory-remote.ts';
import { NotesSync, Stop, type NoteState } from './service.ts';
import { NotesService } from './service-loop.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-notes-fix-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface Box {
  root: string;
  stateDir: string;
  server: MemoryServer;
  sync: NotesSync;
  st: (title: string) => NoteState;
  file: (title: string) => string;
  save: (title: string, text: string) => void;
  restart: () => NotesSync;
}

async function box(notes: Record<string, string>): Promise<Box> {
  const root = join(dir, 'notes');
  const stateDir = join(dir, 'state');
  mkdirSync(root, { recursive: true });
  for (const [title, body] of Object.entries(notes)) {
    mkdirSync(join(root, title), { recursive: true });
    writeFileSync(join(root, title, title + '.md'), '# ' + title + '\n\n' + body);
  }
  const server = new MemoryServer();
  const b: Box = {
    root, stateDir, server,
    sync: new NotesSync({ root, stateDir, remote: server.remote() }),
    st: (title) => b.sync.noteOf(join(title, title + '.md'))!,
    file: (title) => readFileSync(join(root, title, title + '.md'), 'utf8'),
    save: (title, text) => {
      const path = join(root, title, title + '.md');
      writeFileSync(path, text);
      const s = Date.now() / 1000 + 2;
      utimesSync(path, s, s);
    },
    restart: () => (b.sync = new NotesSync({ root, stateDir, remote: server.remote() })),
  };
  await b.sync.round();
  return b;
}

/** Each word is in the file, on the server, or in her list. */
function kept(b: Box, title: string, ...words: string[]) {
  const st = b.st(title);
  const all = b.file(title) + '\n' + b.server.docs.get(st.docId)!.text + '\n' + b.server.listText(st.docId);
  for (const w of words) expect(all, w).toContain(w);
}

describe('words kept inside one pass', () => {
  it('her edit between the read and the push is never rolled back: the save is merged again from the fresh text', async () => {
    const b = await box({ Ledger: 'Alpha one two three.\n\nBravo four five.\n' });
    const st = b.st('Ledger');
    b.save('Ledger', b.file('Ledger').replace('three.', 'three agentquill.'));
    let once = true;
    b.server.hook = (point, id) => {
      if (point === 'before-push' && once) {
        once = false;
        b.server.her(id, (t) => t.replace('Alpha one', 'Alpha herlark one'));
      }
    };
    await b.sync.syncNote(st);
    await b.sync.syncNote(st);
    kept(b, 'Ledger', 'herlark', 'agentquill');
    expect(b.server.docs.get(st.docId)!.text).toContain('herlark');
  });

  it('an agent revising a waiting passage while she edits another keeps her edit: merged against the last agreement', async () => {
    const b = await box({ Plans: 'Alpha one two.\n\nBravo three four.\n\nCharlie five six.\n' });
    const st = b.st('Plans');
    b.server.her(st.docId, (t) => t.replace('Alpha one', 'Alpha herfirst one'));
    b.save('Plans', b.file('Plans').replace('two.', 'two agentfirst.'));
    await b.sync.syncNote(st);
    expect(st.regions.length, 'the clash waits').toBe(1);
    b.server.her(st.docId, (t) => t.replace('Charlie five', 'Charlie hersecond five'));
    b.save('Plans', b.file('Plans').replace('agentfirst', 'agentfirst agentsecond'));
    await b.sync.syncNote(st);
    await b.sync.syncNote(st);
    kept(b, 'Plans', 'herfirst', 'agentfirst', 'hersecond', 'agentsecond');
    expect(b.server.docs.get(st.docId)!.text).toContain('hersecond');
  });

  it('a save that lands in the moment the sync writes the file is kept and read as a save', async () => {
    const b = await box({ Diary: 'Alpha one two.\n\nBravo three four.\n' });
    const st = b.st('Diary');
    b.server.her(st.docId, (t) => t.replace('Bravo three', 'Bravo herwren three'));
    const save = b.sync.versions.save.bind(b.sync.versions);
    let once = true;
    b.sync.versions.save = (key, text) => {
      const n = save(key, text);
      if (once) {
        once = false;
        b.save('Diary', b.file('Diary').replace('two.', 'two agentfinch.'));
      }
      return n;
    };
    await b.sync.syncNote(st);
    await b.sync.syncNote(st);
    await b.sync.syncNote(st);
    expect(b.file('Diary')).toContain('agentfinch');
    expect(b.file('Diary')).toContain('herwren');
    expect(b.server.docs.get(st.docId)!.text).toContain('agentfinch');
  });

  it('the same words elsewhere in the note are not a move: an old save that reverses her change is a put-back', () => {
    const P = ['## North', '', 'Status: Pending', '', '## South', '', 'Status: Approved'].join('\n');
    const Q = P.replace('Status: Pending', 'Status: Approved');
    const known: Known[] = [{ file: P, server: P, from: 'adopt' }, { file: Q, server: Q, from: 'server' }];
    const forced = putBacks(known, Q, P);
    expect(forced.length).toBeGreaterThan(0);
    const { M } = merge3(Q, Q, P, forced);
    expect(M.split('\n').filter((l) => l === 'Status: Approved')).toHaveLength(2);
  });

  it('a note moved, and another made at its old path, never sends the new words to the old note', async () => {
    const b = await box({ Garden: 'Alpha one two.\n' });
    const st = b.st('Garden');
    mkdirSync(join(b.root, 'Archive'));
    renameSync(join(b.root, 'Garden'), join(b.root, 'Archive', 'Garden'));
    mkdirSync(join(b.root, 'Garden'));
    writeFileSync(join(b.root, 'Garden', 'Garden.md'), '# Garden\n\nA new note newcomer words.\n');
    await b.sync.syncNote(st);
    expect(b.server.docs.get(st.docId)!.text).not.toContain('newcomer');
    expect(st.rel).toBe(join('Archive', 'Garden', 'Garden.md'));
  });

  it('keeps CRLF line endings when it writes, in the saved versions and when one is put back', async () => {
    const b = await box({});
    mkdirSync(join(b.root, 'Crlf'));
    writeFileSync(join(b.root, 'Crlf', 'Crlf.md'), '# Crlf\r\n\r\nAlpha one.\r\n\r\nBravo two.\r\n');
    await b.sync.round();
    const st = b.st('Crlf');
    b.server.her(st.docId, (t) => t.replace('Bravo two', 'Bravo herkite two'));
    await b.sync.syncNote(st);
    expect(b.file('Crlf')).toBe('# Crlf\r\n\r\nAlpha one.\r\n\r\nBravo herkite two.\r\n');
    const v = new Versions(b.stateDir);
    expect(v.read(st.docId, v.list(st.docId).at(-1)!)).toContain('\r\n');
    b.sync.putBack(st.docId);
    expect(b.file('Crlf')).toBe('# Crlf\r\n\r\nAlpha one.\r\n\r\nBravo two.\r\n');
  });

  it('an old save that changes a waiting passage keeps the newer words it would drop elsewhere', async () => {
    const b = await box({ Ledger: 'Alpha one two three.\n\nBravo four five six.\n' });
    const st = b.st('Ledger');
    const base = b.file('Ledger');
    // A passage that waits: both changed Alpha.
    b.server.her(st.docId, (t) => t.replace('Alpha one two three.', 'Alpha one two three herlark.'));
    b.save('Ledger', base.replace('Alpha one two three.', 'Alpha one two three agentfinch.'));
    await b.sync.syncNote(st);
    expect(st.regions.length).toBeGreaterThan(0);
    const before = b.file('Ledger');
    // A newer word elsewhere goes through.
    b.save('Ledger', before.replace('Bravo four five six.', 'Bravo four five six agentwren.'));
    await b.sync.syncNote(st);
    expect(b.server.docs.get(st.docId)!.text).toContain('agentwren');
    // An old save, from before it, revises the waiting passage.
    b.save('Ledger', before.replace('agentfinch', 'agentheron'));
    for (let i = 0; i < 3; i++) await b.sync.round();
    kept(b, 'Ledger', 'herlark', 'agentwren', 'agentheron');
  });

  it('a sync stopped after a suggestion landed but before its answer makes no second one', async () => {
    const b = await box({ Agenda: 'Alpha one two.\n\nBravo three four.\n' });
    const st = b.st('Agenda');
    const old = b.file('Agenda');
    b.server.her(st.docId, (t) => t.replace('Bravo three four.', 'Bravo three four.\n\nHer new line herheron here.'));
    await b.sync.syncNote(st);
    expect(b.file('Agenda')).toContain('herheron');
    b.save('Agenda', old);
    let once = true;
    b.server.hook = (point) => {
      if (point === 'after-suggest' && once) {
        once = false;
        throw new Stop('killed');
      }
    };
    await expect(b.sync.syncNote(st)).rejects.toThrow('killed');
    b.restart();
    await b.sync.round();
    await b.sync.round();
    expect([...b.server.suggestions.values()].filter((s) => s.open)).toHaveLength(1);
    kept(b, 'Agenda', 'herheron');
  });
});

describe('the folder itself', () => {
  it('a folder replaced by a copy stops the sync, and no note is taken as deleted', async () => {
    const b = await box({ Agenda: 'Alpha one two.\n', Ledger: 'Bravo three four.\n' });
    const docs = b.server.docs.size;
    const copy = b.root + '-copy';
    cpSync(b.root, copy, { recursive: true });
    rmSync(b.root, { recursive: true, force: true });
    renameSync(copy, b.root);
    await expect(b.sync.round()).rejects.toThrow(/moved or replaced/);
    expect([...b.sync.notes.values()].filter((st) => st.gone)).toEqual([]);
    expect(b.sync.notices.filter((n) => n.kind === 'deleted')).toEqual([]);
    expect(b.server.docs.size).toBe(docs);
  });
});

describe('pictures', () => {
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

  it('a dropped upload is tried again, and the first copy is not complete until it is in', async () => {
    const b = await box({});
    mkdirSync(join(b.root, 'Album', 'assets'), { recursive: true });
    writeFileSync(join(b.root, 'Album', 'assets', 'p.png'), PNG);
    writeFileSync(join(b.root, 'Album', 'Album.md'), '# Album\n\n![](assets/p.png)\n');
    const held = new Set<string>();
    let drop = 1;
    const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const named = /\/assets\/([^/]+)$/.exec(url.pathname);
      if (named && init.method === 'HEAD') return new Response(null, { status: held.has(decodeURIComponent(named[1]!)) ? 200 : 404 });
      if (url.pathname.endsWith('/assets') && init.method === 'POST') {
        if (drop-- > 0) throw new Error('the network went away');
        held.add(url.searchParams.get('filename')!);
        return Response.json({ filename: url.searchParams.get('filename') });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;
    const client = createApi({ serverUrl: 'http://notes.invalid', token: 'mm_sk_' + 'e'.repeat(64), fetchImpl });
    const log: string[] = [];
    const service = new NotesService({ sync: b.sync, client, hook: async () => {}, log: (l) => log.push(l), sleep: async () => {} });
    await service.pass();
    expect(held.size).toBe(0);
    expect(log.some((l) => l.startsWith('first copy complete'))).toBe(false);
    await service.pass(true);
    expect([...held]).toEqual(['p.png']);
    expect(log.filter((l) => l.startsWith('first copy complete'))).toEqual([expect.stringMatching(/1 pictures/)]);
  });
});

describe('the folder is safe', () => {
  it('a note file swapped for a link is never read: nothing outside the folder is sent', async () => {
    const b = await box({ Secret: 'Alpha one.\n' });
    const st = b.st('Secret');
    writeFileSync(join(dir, 'outside.md'), '# Secret\n\nAlpha outsidesecret.\n');
    rmSync(join(b.root, 'Secret', 'Secret.md'));
    symlinkSync(join(dir, 'outside.md'), join(b.root, 'Secret', 'Secret.md'));
    // As a file event would: the note's sync, before any pass.
    await b.sync.syncNote(st).catch(() => undefined);
    expect(b.server.docs.get(st.docId)!.text).not.toContain('outsidesecret');
    // The note's folder swapped for a link to a folder outside holding the same id.
    const away = join(dir, 'away', 'Secret');
    mkdirSync(away, { recursive: true });
    writeFileSync(join(away, 'Secret.md'), '# Secret\n\nAlpha awaysecret.\n');
    writeFileSync(join(away, 'meta.json'), readFileSync(join(b.root, 'Secret', 'meta.json')));
    rmSync(join(b.root, 'Secret'), { recursive: true });
    symlinkSync(away, join(b.root, 'Secret'));
    await b.sync.syncNote(st).catch(() => undefined);
    expect(b.server.docs.get(st.docId)!.text).not.toContain('awaysecret');
  });

  it('a link at a temporary name, or a meta.json that is a link, never makes the sync write outside the folder', async () => {
    const b = await box({ Inbox: 'Alpha one.\n' });
    const st = b.st('Inbox');
    writeFileSync(join(dir, 'target.txt'), 'untouched');
    symlinkSync(join(dir, 'target.txt'), join(b.root, 'Inbox', '.Inbox.md.notes-sync-tmp'));
    b.server.her(st.docId, (t) => t.replace('Alpha one', 'Alpha herword one'));
    await b.sync.syncNote(st);
    expect(readFileSync(join(dir, 'target.txt'), 'utf8')).toBe('untouched');
    expect(b.file('Inbox')).toContain('herword');
    mkdirSync(join(b.root, 'Linked'));
    writeFileSync(join(b.root, 'Linked', 'Linked.md'), '# Linked\n\nBravo.\n');
    symlinkSync(join(dir, 'made-outside.json'), join(b.root, 'Linked', 'meta.json'));
    await b.sync.round();
    expect(existsSync(join(dir, 'made-outside.json'))).toBe(false);
  });

  it('before the first copy is complete, a note outside the confirmed list stops the sync before it is sent', async () => {
    const root = join(dir, 'notes');
    for (const t of ['Kept', 'Extra']) {
      mkdirSync(join(root, t), { recursive: true });
      writeFileSync(join(root, t, t + '.md'), '# ' + t + '\n\nAlpha.\n');
    }
    const server = new MemoryServer();
    const sync = new NotesSync({ root, stateDir: join(dir, 'state'), remote: server.remote(), confirmed: new Set([join('Kept', 'Kept.md')]) });
    await expect(sync.round()).rejects.toThrow(/not in the list you confirmed/);
    expect([...server.docs.values()].map((d) => d.title)).not.toContain('Extra');
  });

  it('one note whose id is taken is listed, and every other new note is still copied', async () => {
    const root = join(dir, 'notes');
    const server = new MemoryServer();
    for (const t of ['Aa', 'Bb', 'Cc']) {
      mkdirSync(join(root, t), { recursive: true });
      writeFileSync(join(root, t, t + '.md'), '# ' + t + '\n\nAlpha.\n');
    }
    const first = '00000000-0000-4000-8000-000000000001';
    writeFileSync(join(root, 'Aa', 'meta.json'), JSON.stringify({ id: first, title: 'Aa' }));
    server.taken.add(first);
    const sync = new NotesSync({ root, stateDir: join(dir, 'state'), remote: server.remote() });
    await sync.round();
    expect([...server.docs.values()].map((d) => d.title).sort()).toEqual(['Bb', 'Cc']);
    expect(sync.waiting()).toEqual([expect.objectContaining({ rel: join('Aa', 'Aa.md'), what: 'note' })]);
  });

  it('a meta.json naming a note this sync did not make never ties the file to it', async () => {
    const b = await box({ Mine: 'Alpha one.\n' });
    const other = '00000000-0000-4000-8000-000000000002';
    b.server.docs.set(other, { id: other, title: 'Hers', text: 'Her own words.\n', createdAt: 1, updatedAt: 1 });
    mkdirSync(join(b.root, 'Intruder'));
    writeFileSync(join(b.root, 'Intruder', 'Intruder.md'), '# Intruder\n\nIntruding words.\n');
    writeFileSync(join(b.root, 'Intruder', 'meta.json'), JSON.stringify({ id: other, title: 'Intruder' }));
    await b.sync.round();
    expect(b.server.docs.get(other)!.text).toBe('Her own words.\n');
    expect([...b.server.suggestions.values()].filter((s) => s.docId === other)).toEqual([]);
    expect(b.sync.waiting()).toEqual([expect.objectContaining({ rel: join('Intruder', 'Intruder.md') })]);
  });
});

describe('the notes command', () => {
  async function cli(args: string[], env: Record<string, string>, fetchImpl?: typeof fetch) {
    const out: string[] = [];
    const err: string[] = [];
    let calls = 0;
    const code = await runCli(args, {
      env: { MOSS_MULTI_SERVER: 'http://127.0.0.1:9', MOSS_MULTI_API_KEY: 'mm_sk_' + 'c'.repeat(64), HOME: dir, ...env }, cwd: () => dir,
      stdout: (c) => out.push(String(c)), stderr: (l) => err.push(l),
      fetchImpl: (fetchImpl ?? (async () => {
        calls++;
        throw new Error('no server here');
      })) as never,
    });
    return { code, out: out.join(''), err: err.join('\n'), calls };
  }
  const notesAt = () => {
    const folder = join(dir, 'notes');
    mkdirSync(join(folder, 'Field'), { recursive: true });
    writeFileSync(join(folder, 'Field', 'Field.md'), '# Field\n\nAlpha.\n');
    return folder;
  };

  it('sends nothing before the list is confirmed; dry-run lists it and confirm takes only its own code', async () => {
    const folder = notesAt();
    const env = { MOSS_MULTI_NOTES_STATE: join(dir, 'state') };
    const refused = await cli(['notes', 'sync', folder], env);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/confirm/);
    expect(refused.calls).toBe(0);
    const dry = await cli(['notes', 'dry-run', folder], env);
    expect(dry.out).toMatch(/note\s+\d+\s+Field\/Field\.md/);
    const code = /notes confirm \S+ (\w+)/.exec(dry.out)![1]!;
    expect((await cli(['notes', 'confirm', folder, 'nope'], env)).code).toBe(1);
    expect((await cli(['notes', 'confirm', folder, code], env)).code).toBe(0);
    writeFileSync(join(folder, 'Field', 'Field.md'), '# Field\n\nAlpha, longer now.\n');
    mkdirSync(join(folder, 'Later'));
    writeFileSync(join(folder, 'Later', 'Later.md'), '# Later\n\nBravo.\n');
    const extra = await cli(['notes', 'sync', folder], env);
    expect(extra.err).toMatch(/did not confirm.*Later/);
    expect(extra.calls).toBe(0);
  });

  it('a folder synced with its own --state is still refused by sync and watch', async () => {
    const folder = notesAt();
    const env = { MOSS_MULTI_NOTES_STATE: join(dir, 'state') };
    const custom = join(dir, 'custom-state');
    const dry = await cli(['notes', 'dry-run', folder, '--state', custom], env);
    await cli(['notes', 'confirm', folder, /notes confirm \S+ (\w+)/.exec(dry.out)![1]!, '--state', custom], env);
    const synced = await cli(['notes', 'sync', folder, '--state', custom], env);
    expect(synced.err).toMatch(/cannot reach/);
    for (const args of [['sync', folder], ['watch', folder], ['init', folder]]) {
      const run = await cli(args, env);
      expect(run.code, args.join(' ')).toBe(1);
      expect(run.err, args.join(' ')).toMatch(/synced by .moss-multi notes./);
    }
  });

  it('forget removes the meta.json files it made and its mark, keeps the saved versions until asked, and says how to revoke the key', async () => {
    const folder = notesAt();
    const env = { MOSS_MULTI_NOTES_STATE: join(dir, 'state') };
    const stateDir = join(dir, 'state', 'x');
    registerFolder({ HOME: dir }, folder, stateDir);
    writeFileSync(join(folder, 'Field', 'meta.json'), JSON.stringify({ id: '00000000-0000-4000-8000-000000000003' }));
    const { updateRegistered } = await import('./folder.ts');
    updateRegistered({ HOME: dir }, folder, (e) => void e.metas.push(join('Field', 'meta.json')));
    new Versions(stateDir).save('doc', 'an earlier version');
    const run = await cli(['notes', 'forget', folder, '--state', stateDir], env);
    expect(run.code).toBe(0);
    expect(existsSync(join(folder, 'Field', 'meta.json'))).toBe(false);
    expect(existsSync(join(folder, '.moss-multi-notes'))).toBe(false);
    expect(readRegistered({ HOME: dir }, folder)).toBeNull();
    expect(readdirSync(join(stateDir, 'versions'))).toHaveLength(1);
    expect(run.out).toMatch(/kept in .*versions/);
    expect(run.out).toMatch(/revoke/);
    expect(existsSync(join(folder, 'Field', 'Field.md'))).toBe(true);
    await cli(['notes', 'forget', folder, '--state', stateDir, '--remove-versions'], env);
    expect(existsSync(stateDir)).toBe(false);
    expect(metaId(folder, join('Field', 'Field.md'))).toBeNull();
    expect(registerDir({ HOME: dir })).toContain(dir);
  });
});
