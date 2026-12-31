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
import { admitFile, metaId, readRegistered, registerDir, registerFolder, Versions } from './folder.ts';
import { type Forced, merge3, putBacks, type Known } from './lines.ts';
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

  it('both changing the same line: the app keeps hers, the file\'s version is one suggestion, and later edits go through', async () => {
    const b = await box({ Plans: 'Alpha one two.\n\nBravo three four.\n\nCharlie five six.\n' });
    const st = b.st('Plans');
    b.server.her(st.docId, (t) => t.replace('Alpha one', 'Alpha herfirst one'));
    b.save('Plans', b.file('Plans').replace('two.', 'two agentfirst.'));
    await b.sync.syncNote(st);
    expect([...b.server.suggestions.values()].filter((x) => x.open), 'one suggestion').toHaveLength(1);
    expect(st.stopped).toBeUndefined();
    b.server.her(st.docId, (t) => t.replace('Charlie five', 'Charlie hersecond five'));
    b.save('Plans', b.file('Plans').replace('Bravo three four.', 'Bravo three four agentsecond.'));
    await b.sync.syncNote(st);
    await b.sync.syncNote(st);
    kept(b, 'Plans', 'herfirst', 'agentfirst', 'hersecond', 'agentsecond');
    expect(b.server.docs.get(st.docId)!.text).toContain('agentsecond');
    expect(b.file('Plans')).toContain('hersecond');
  });

  it('a save written into the file in the moment the sync replaces it is found in the kept copy and is the next save', async () => {
    const b = await box({ Diary: 'Alpha one two.\n\nBravo three four.\n' });
    const path = join(b.root, 'Diary', 'Diary.md');
    let once = true;
    // A clock that moves on with each look, so the watch on the earlier file ends between passes.
    let now = 0;
    // In place, as most editors and agents write: into the file the sync is about to replace.
    b.sync = new NotesSync({ root: b.root, stateDir: b.stateDir, remote: b.server.remote(), now: () => (now += 1_500), hook: (point) => {
      if (point === 'before-write' && once) {
        once = false;
        writeFileSync(path, readFileSync(path, 'utf8').replace('two.', 'two agentfinch.'));
      }
    } });
    const st = b.st('Diary');
    b.server.her(st.docId, (t) => t.replace('Bravo three', 'Bravo herwren three'));
    for (let i = 0; i < 3; i++) await b.sync.syncNote(st);
    expect(b.file('Diary')).toContain('agentfinch');
    expect(b.file('Diary')).toContain('herwren');
    expect(b.server.docs.get(st.docId)!.text).toContain('agentfinch');
  });

  it('a late save into the file the sync replaced, a little after, is the next save', async () => {
    const b = await box({ Diary: 'Alpha one two.\n\nBravo three four.\n' });
    let now = 1_000;
    b.sync = new NotesSync({ root: b.root, stateDir: b.stateDir, remote: b.server.remote(), now: () => now });
    const st = b.st('Diary');
    const old = b.file('Diary');
    b.server.her(st.docId, (t) => t.replace('Bravo three', 'Bravo herwren three'));
    await b.sync.syncNote(st);
    expect(b.file('Diary')).toContain('herwren');
    // A program still holding the old file writes to it.
    writeFileSync(st.watch!.aside, old.replace('two.', 'two agentlate.'));
    // Taken once the watch is over, so a program still writing is taken whole.
    now += 500;
    await b.sync.syncNote(st);
    expect(b.server.docs.get(st.docId)!.text).not.toContain('agentlate');
    now += 2_000;
    for (let i = 0; i < 3; i++) await b.sync.syncNote(st);
    expect(b.server.docs.get(st.docId)!.text).toContain('agentlate');
    expect(b.file('Diary')).toContain('agentlate');
    expect(b.file('Diary')).toContain('herwren');
    now += 2_100;
    await b.sync.syncNote(st);
    expect(st.watch, 'the copy is watched only a little while').toBeUndefined();
  });

  it('the same words elsewhere in the note are not a move: an old save that reverses her change is a put-back', () => {
    const P = ['## North', '', 'Status: Pending', '', '## South', '', 'Status: Approved'].join('\n');
    const Q = P.replace('Status: Pending', 'Status: Approved');
    const known: Known[] = [{ file: P, server: P, from: 'adopt' }, { file: Q, server: Q, from: 'server' }];
    const forced = putBacks(known, Q, P) as Forced[];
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

  it('keeps CRLF line endings when it writes, and in the saved versions', async () => {
    const b = await box({});
    mkdirSync(join(b.root, 'Crlf'));
    writeFileSync(join(b.root, 'Crlf', 'Crlf.md'), '# Crlf\r\n\r\nAlpha one.\r\n\r\nBravo two.\r\n');
    await b.sync.round();
    const st = b.st('Crlf');
    b.server.her(st.docId, (t) => t.replace('Bravo two', 'Bravo herkite two'));
    await b.sync.syncNote(st);
    expect(b.file('Crlf')).toBe('# Crlf\r\n\r\nAlpha one.\r\n\r\nBravo herkite two.\r\n');
    const v = new Versions(b.stateDir);
    expect(v.read(st.docId, v.list(st.docId).at(-1)!)).toBe('# Crlf\r\n\r\nAlpha one.\r\n\r\nBravo two.\r\n');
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

describe('a note that stops', () => {
  const open = (b: Box) => [...b.server.comments.values()].filter((c) => !c.resolved);

  it('renamed on both sides, each its own way: the note stops, both are kept as they are, and it is listed', async () => {
    const b = await box({ Ledger: 'Alpha one two.\n' });
    const st = b.st('Ledger');
    const doc = b.server.docs.get(st.docId)!;
    doc.title = 'Ledger app';
    doc.updatedAt = Date.now();
    b.save('Ledger', b.file('Ledger').replace('# Ledger', '# Ledger mac'));
    await b.sync.syncNote(st);
    expect(st.stopped?.why).toMatch(/renamed on both sides/);
    expect(b.file('Ledger')).toContain('# Ledger mac');
    expect(b.server.docs.get(st.docId)!.title).toBe('Ledger app');
    expect(open(b).map((c) => c.text)).toEqual([expect.stringMatching(/stopped syncing/)]);
    // Edits on either side wait while it is stopped.
    b.server.her(st.docId, (t) => t.replace('two.', 'two herwren.'));
    await b.sync.syncNote(st);
    expect(b.file('Ledger')).not.toContain('herwren');
  });

  it('one property changed on both sides stops the note; two different properties do not', async () => {
    const b = await box({ Plans: '' });
    const path = join(b.root, 'Plans', 'Plans.md');
    writeFileSync(path, '---\nstatus: draft\nowner: ana\n---\n# Plans\n\nAlpha one.\n');
    await b.sync.round();
    const st = b.st('Plans');
    expect(b.server.docs.get(st.docId)!.text).toContain('status: draft');
    b.server.her(st.docId, (t) => t.replace('owner: ana', 'owner: bo'));
    b.save('Plans', b.file('Plans').replace('status: draft', 'status: done'));
    await b.sync.syncNote(st);
    await b.sync.syncNote(st);
    // Neighbouring lines: the app keeps its own and the file's is a suggestion, but nothing stops.
    expect(st.stopped).toBeUndefined();
    expect(b.file('Plans')).toContain('owner: bo');
    kept(b, 'Plans', 'status: done', 'owner: bo');
    b.server.her(st.docId, (t) => t.replace('status: draft', 'status: later'));
    b.save('Plans', b.file('Plans').replace('status: draft', 'status: never'));
    await b.sync.syncNote(st);
    expect(st.stopped?.why).toMatch(/property "status" was changed on both sides/);
    expect(b.file('Plans')).toContain('status: never');
    expect(b.server.docs.get(st.docId)!.text).toContain('status: later');
  });

  it('a suggestion the app keeps only part of stops the note, and the file is kept as it was', async () => {
    const b = await box({ Plans: 'Alpha one two.\n\nBravo three four.\n' });
    const st = b.st('Plans');
    b.server.partialSuggestions = true;
    b.server.her(st.docId, (t) => t.replace('Alpha one', 'Alpha herfirst one'));
    b.save('Plans', b.file('Plans').replace('Alpha one', 'Alpha agentfirst one'));
    await b.sync.syncNote(st);
    expect(st.stopped?.why).toMatch(/only part/);
    expect(b.file('Plans')).toContain('agentfirst');
    expect(b.server.docs.get(st.docId)!.text).toContain('herfirst');
  });

  it('a stopped note goes on once the file and the app hold the same text again', async () => {
    const b = await box({ Ledger: 'Alpha one two.\n' });
    const st = b.st('Ledger');
    const doc = b.server.docs.get(st.docId)!;
    doc.title = 'Ledger app';
    b.save('Ledger', b.file('Ledger').replace('# Ledger', '# Ledger mac'));
    await b.sync.syncNote(st);
    expect(st.stopped).toBeDefined();
    doc.title = 'Ledger mac';
    doc.updatedAt = Date.now();
    await b.sync.syncNote(st);
    expect(st.stopped).toBeUndefined();
    expect(open(b)).toEqual([]);
    b.server.her(st.docId, (t) => t.replace('two.', 'two herwren.'));
    await b.sync.syncNote(st);
    expect(b.file('Ledger')).toContain('herwren');
  });
});

describe('a sync stopped part way', () => {
  it('stopped after a push landed but before its answer: sent again under its op id, it lands nothing more', async () => {
    const b = await box({ Agenda: 'Alpha one two.\n' });
    const st = b.st('Agenda');
    b.save('Agenda', b.file('Agenda').replace('two.', 'two agentonce.'));
    let once = true;
    b.server.hook = (point) => {
      if (point === 'after-push' && once) {
        once = false;
        b.server.her(st.docId, (t) => t.replace('Alpha', 'Alpha herlater'));
        throw new Stop('killed');
      }
    };
    await expect(b.sync.syncNote(st)).rejects.toThrow('killed');
    b.restart();
    for (let i = 0; i < 2; i++) await b.sync.round();
    const text = b.server.docs.get(b.st('Agenda').docId)!.text;
    expect(text.split('agentonce')).toHaveLength(2);
    expect(text).toContain('herlater');
    expect(b.file('Agenda')).toContain('herlater');
    expect(b.server.replays).toBeGreaterThan(0);
  });

  it('stopped after a push landed, its answer no longer kept: op-done, and the note is read, not stopped', async () => {
    const b = await box({ Agenda: 'Alpha one two.\n' });
    const st = b.st('Agenda');
    b.save('Agenda', b.file('Agenda').replace('two.', 'two agentonce.'));
    let once = true;
    b.server.hook = (point) => {
      if (point === 'after-push' && once) {
        once = false;
        b.server.her(st.docId, (t) => t.replace('Alpha', 'Alpha herlater'));
        for (const op of b.server.ops.keys()) b.server.spent.add(op);
        throw new Stop('killed');
      }
    };
    await expect(b.sync.syncNote(st)).rejects.toThrow('killed');
    b.restart();
    for (let i = 0; i < 2; i++) await b.sync.round();
    const text = b.server.docs.get(b.st('Agenda').docId)!.text;
    expect(text.split('agentonce')).toHaveLength(2);
    expect(b.file('Agenda')).toContain('herlater');
    expect(b.file('Agenda')).toContain('agentonce');
    expect(b.st('Agenda').stopped).toBeUndefined();
    expect(b.server.replays).toBeGreaterThan(0);
  });

  it('stopped after a create landed but before its answer: one note in the app, tied to the file', async () => {
    const b = await box({});
    b.server.hook = (point) => {
      if (point === 'after-create') {
        b.server.hook = undefined;
        throw new Stop('killed');
      }
    };
    mkdirSync(join(b.root, 'Fresh'));
    writeFileSync(join(b.root, 'Fresh', 'Fresh.md'), '# Fresh\n\nA new note.\n');
    await expect(b.sync.round()).rejects.toThrow('killed');
    b.restart();
    await b.sync.round();
    expect(b.server.docs.size).toBe(1);
    expect(b.sync.unsynced.size).toBe(0);
    expect(b.st('Fresh').docId).toBe([...b.server.docs.keys()][0]);
  });

  it('a quick pass skips a note neither side changed, and syncs one the app changed', async () => {
    const b = await box({ Agenda: 'Alpha one.\n', Ledger: 'Bravo two.\n' });
    const ledger = b.st('Ledger');
    b.server.her(ledger.docId, (t) => t.replace('two.', 'two herwren.'));
    const synced = await b.sync.round(true);
    expect(synced.map((st) => st.rel)).toEqual([ledger.rel]);
    expect(b.file('Ledger')).toContain('herwren');
  });
});

describe('the folder itself', () => {
  it('reads only a regular file inside the folder, no larger than its bound', () => {
    const root = join(dir, 'gate');
    mkdirSync(join(root, 'A'), { recursive: true });
    writeFileSync(join(root, 'A', 'A.md'), 'x'.repeat(100));
    writeFileSync(join(dir, 'outside.md'), 'outside words');
    symlinkSync(join(dir, 'outside.md'), join(root, 'A', 'B.md'));
    expect(admitFile(root, join('A', 'A.md'), 100).byteLength).toBe(100);
    expect(() => admitFile(root, join('A', 'A.md'), 99)).toThrow(/larger than 99 bytes/);
    expect(() => admitFile(root, join('A', 'B.md'), 1000)).toThrow();
    expect(() => admitFile(root, join('..', 'outside.md'), 1000)).toThrow();
  });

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
    const service = new NotesService({ sync: b.sync, client, log: (l) => log.push(l), sleep: async () => {} });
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
    const sync = new NotesSync({ root, stateDir: join(dir, 'state'), remote: server.remote(), confirmed: new Map([[join('Kept', 'Kept.md'), '']]) });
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

  it('takes no --state: one state folder per folder', async () => {
    const folder = notesAt();
    const env = { MOSS_MULTI_NOTES_STATE: join(dir, 'state') };
    const run = await cli(['notes', 'sync', folder, '--state', join(dir, 'custom-state')], env);
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/unknown option --state/);
  });

  it('undo leaves the folder the sync\'s no more, keeps the saved versions and its meta.json files, and says how to revoke the key', async () => {
    const folder = notesAt();
    const env = { MOSS_MULTI_NOTES_STATE: join(dir, 'state') };
    const { stateDirFor } = await import('./folder.ts');
    const stateDir = stateDirFor(env, folder);
    registerFolder({ HOME: dir }, folder, stateDir);
    writeFileSync(join(folder, 'Field', 'meta.json'), JSON.stringify({ id: '00000000-0000-4000-8000-000000000003' }));
    new Versions(stateDir).save('doc', 'an earlier version');
    const run = await cli(['notes', 'undo', folder], env);
    expect(run.code).toBe(0);
    expect(existsSync(join(folder, '.moss-multi-notes'))).toBe(false);
    expect(readRegistered({ HOME: dir }, folder)).toBeNull();
    expect(readdirSync(join(stateDir, 'versions'))).toHaveLength(1);
    expect(run.out).toMatch(/versions of the notes are in .*versions/);
    expect(run.out).toMatch(/revoke/);
    expect(metaId(folder, join('Field', 'Field.md'))).toBe('00000000-0000-4000-8000-000000000003');
    expect(registerDir({ HOME: dir })).toContain(dir);
  });

});
