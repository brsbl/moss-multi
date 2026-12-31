// The notes sync's write path and its edges: the swap that moves the old file aside and links the new one in, the
// journal that puts a cut-short step right at the next start, identity before every send, agreement only after what
// was written reads back, and the cases the reviews named, each made to happen.
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApi } from '../api.ts';
import { RateLimited } from '../sync.ts';
import { admitFile, cleanTemps, KEEP_VERSIONS_MS, lockFolder, swapFile, Versions, writeFaults } from './folder.ts';
import { type Known, lineDiff, putBacks, TooManyLines } from './lines.ts';
import { MemoryServer } from './memory-remote.ts';
import { NotesService, wait } from './service-loop.ts';
import { NotesSync, propertyClash, Stop, withTitle } from './service.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-write-'));
});
afterEach(() => {
  try {
    chmodSync(join(dir, 'notes', 'Other'), 0o755);
  } catch {
    // Not made.
  }
  rmSync(dir, { recursive: true, force: true });
});

function box(notes: Record<string, string>, more: Partial<ConstructorParameters<typeof NotesSync>[0]> = {}) {
  const root = join(dir, 'notes');
  const stateDir = join(dir, 'state');
  mkdirSync(root, { recursive: true });
  for (const [title, body] of Object.entries(notes)) {
    mkdirSync(join(root, title), { recursive: true });
    writeFileSync(join(root, title, title + '.md'), '# ' + title + '\n\n' + body);
  }
  const server = new MemoryServer();
  const make = (extra: Partial<ConstructorParameters<typeof NotesSync>[0]> = {}) => new NotesSync({ root, stateDir, remote: server.remote(), ...more, ...extra });
  return {
    root, stateDir, server, make,
    path: (title: string) => join(root, title, title + '.md'),
    file: (title: string) => readFileSync(join(root, title, title + '.md'), 'utf8'),
  };
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** An API whose asset routes keep pictures per note, and count every request. */
function assets() {
  const held = new Map<string, Buffer>();
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push((init.method ?? 'GET') + ' ' + url.pathname);
    const named = /\/docs\/([^/]+)\/assets\/([^/]+)$/.exec(url.pathname);
    if (named) {
      const bytes = held.get(named[1] + '/' + decodeURIComponent(named[2]!));
      if (!bytes) return new Response(null, { status: 404 });
      const hash = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex');
      return new Response(init.method === 'HEAD' ? null : new Uint8Array(bytes), { status: 200, headers: { 'x-content-sha256': hash, etag: '"' + hash + '"' } });
    }
    const up = /\/docs\/([^/]+)\/assets$/.exec(url.pathname);
    if (up && init.method === 'POST') {
      const name = url.searchParams.get('filename')!;
      held.set(up[1] + '/' + name, Buffer.from(await new Response(init.body as ConstructorParameters<typeof Response>[0]).arrayBuffer()));
      return Response.json({ filename: name });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;
  return { held, calls, client: createApi({ serverUrl: 'http://notes.invalid', token: 'mm_sk_' + 'f'.repeat(64), fetchImpl, uploadRetries: 0 }) };
}

describe('the swap', () => {
  it('a file that appears in the moment the place is empty stands; ours is not placed, and the old one is kept aside', () => {
    const b = box({ A: 'one\n' });
    const path = b.path('A');
    let aside = '';
    const done = swapFile(b.root, join('A', 'A.md'), '# A\n\ntwo\n', '# A\n\none\n', (a) => (aside = a), (step) => {
      if (step === 'aside') writeFileSync(path, '# A\n\nagent\n');
    });
    expect(done.result).toBe('raced');
    expect(readFileSync(path, 'utf8')).toBe('# A\n\nagent\n');
    expect(readFileSync(aside, 'utf8')).toBe('# A\n\none\n');
    expect(done.displaced).toBeUndefined();
  });

  it('a save that lands between the read and the swap is named as displaced, never lost', () => {
    const b = box({ A: 'one\n' });
    const path = b.path('A');
    const done = swapFile(b.root, join('A', 'A.md'), '# A\n\ntwo\n', '# A\n\none\n', () => {}, (step) => {
      if (step === 'temp-written') {
        writeFileSync(path + '.new', '# A\n\none agent\n');
        renameSync(path + '.new', path);
      }
    });
    expect(done.result).toBe('written');
    expect(done.displaced).toBe('# A\n\none agent\n');
  });

  it('through the sync: an agent\'s save in each step of the swap ends up in the file and the app, beside her edit', async () => {
    for (const at of ['before-write', 'swap-aside', 'after-write'] as const) {
      // A folder of its own each time: the sync refuses a folder replaced under the same path.
      rmSync(dir, { recursive: true, force: true });
      dir = mkdtempSync(join(tmpdir(), 'mm-write-'));
      const b = box({ Diary: 'Alpha one two.\n\nBravo three four.\n' });
      let once = true;
      // A clock that moves on with each look, so the watch on the earlier file ends between passes.
      let now = 0;
      const sync = b.make({ now: () => (now += 1_500), hook: (point) => {
        if (point !== at || !once) return;
        once = false;
        // A save by rename, as most editors make one; where the place is empty, a new file.
        const was = existsSync(b.path('Diary')) ? readFileSync(b.path('Diary'), 'utf8') : '# Diary\n\nAlpha one two.\n\nBravo three four.\n';
        writeFileSync(b.path('Diary') + '.x', was.replace('two.', 'two agentfinch.'));
        renameSync(b.path('Diary') + '.x', b.path('Diary'));
      } });
      await sync.round();
      const st = sync.noteOf(join('Diary', 'Diary.md'))!;
      b.server.her(st.docId, (t) => t.replace('Bravo three', 'Bravo herwren three'));
      for (let i = 0; i < 4; i++) await sync.syncNote(st);
      const server = b.server.docs.get(st.docId)!.text;
      expect(b.file('Diary') + server, at).toContain('agentfinch');
      expect(server, at).toContain('agentfinch');
      expect(server, at).toContain('herwren');
      expect(b.file('Diary'), at).toContain('herwren');
    }
  });

  it('an in-place write into the old file after the swap is the next save', async () => {
    const b = box({ Diary: 'Alpha one two.\n\nBravo three four.\n' });
    let aside = '';
    let now = 0;
    const sync = b.make({ now: () => (now += 1_500), hook: (point) => {
      if (point === 'after-write' && !aside) {
        const st = [...sync.notes.values()][0]!;
        aside = st.watch!.aside;
      }
    } });
    await sync.round();
    const st = sync.noteOf(join('Diary', 'Diary.md'))!;
    b.server.her(st.docId, (t) => t.replace('Bravo three', 'Bravo herwren three'));
    await sync.syncNote(st);
    expect(aside).not.toBe('');
    // A program that kept the old file open writes into it.
    writeFileSync(aside, '# Diary\n\nAlpha one two agentlate.\n\nBravo three four.\n');
    for (let i = 0; i < 3; i++) await sync.syncNote(st);
    expect(b.server.docs.get(st.docId)!.text).toContain('agentlate');
    expect(b.file('Diary')).toContain('agentlate');
    expect(b.file('Diary')).toContain('herwren');
  });

  it('a stop in each step of the swap is put right at the next start: nothing is lost, and no temporary file stays', async () => {
    for (const at of ['before-write', 'swap-aside', 'after-write'] as const) {
      // A folder of its own each time: the sync refuses a folder replaced under the same path.
      rmSync(dir, { recursive: true, force: true });
      dir = mkdtempSync(join(tmpdir(), 'mm-write-'));
      const b = box({ Diary: 'Alpha one two.\n\nBravo three four.\n' });
      const sync = b.make({ hook: (point) => {
        if (point === at) throw new Stop('killed at ' + at);
      } });
      await sync.round();
      const st = sync.noteOf(join('Diary', 'Diary.md'))!;
      b.server.her(st.docId, (t) => t.replace('Bravo three', 'Bravo herwren three'));
      await expect(sync.syncNote(st)).rejects.toThrow(/killed/);
      const again = b.make();
      await again.round();
      await again.round();
      expect(b.file('Diary'), at).toContain('herwren');
      expect(readdirSync(join(b.root, 'Diary')).filter((n) => n.endsWith('.tmp')), at).toEqual([]);
      expect(again.notes.get(st.docId)!.stopped, at).toBeUndefined();
    }
  });

  it('a full disk while writing leaves the note as it was, and no temporary file', async () => {
    const b = box({ Diary: 'Alpha one two.\n' });
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('Diary', 'Diary.md'))!;
    const before = b.file('Diary');
    b.server.her(st.docId, (t) => t.replace('one', 'one herwren'));
    let failed = 0;
    // The disk runs out partway through the new note file.
    writeFaults.before = (path) => {
      if (path.endsWith('.tmp') && path.includes('Diary.md') && failed++ === 0) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    };
    try {
      await sync.syncNote(st).catch(() => undefined);
    } finally {
      writeFaults.before = undefined;
    }
    expect(failed).toBeGreaterThan(0);
    expect(b.file('Diary')).toBe(before);
    expect(readdirSync(join(b.root, 'Diary')).filter((n) => n.startsWith('.'))).toEqual([]);
    await sync.syncNote(st);
    expect(b.file('Diary')).toContain('herwren');
  });
});

describe('who the note is', () => {
  it('a note replaced at its path by another note in the middle of a sync never gets the other\'s words', async () => {
    const b = box({ Garden: 'Alpha one two.\n' });
    let once = false;
    const sync = b.make({ hook: (point, rel) => {
      if (point !== 'file-read' || !once || !rel.startsWith('Garden')) return;
      once = false;
      // Moved away, and another note with the same name put where it was, between the read and the check after it.
      mkdirSync(join(b.root, 'Archive'), { recursive: true });
      renameSync(join(b.root, 'Garden'), join(b.root, 'Archive', 'Garden'));
      mkdirSync(join(b.root, 'Garden'));
      writeFileSync(b.path('Garden'), '# Garden\n\nnewcomer words.\n');
      writeFileSync(join(b.root, 'Garden', 'meta.json'), JSON.stringify({ id: '00000000-0000-4000-8000-0000000000aa' }));
    } });
    await sync.round();
    const st = sync.noteOf(join('Garden', 'Garden.md'))!;
    writeFileSync(join(b.root, 'Garden', 'Garden.md'), '# Garden\n\nAlpha one two agentedit.\n');
    once = true;
    await sync.syncNote(st);
    await sync.syncNote(st);
    expect(b.server.docs.get(st.docId)!.text).not.toContain('newcomer');
  });

  it('a create whose answer is lost is sent again under the same op id, and the note is tied to it', async () => {
    const b = box({ Fresh: 'Alpha.\n' });
    const sync = b.make();
    const remote = sync.remote;
    let drop = true;
    sync.remote = { ...remote, docs: async () => {
      if (drop && b.server.docs.size) {
        drop = false;
        throw new Error('the network went away');
      }
      return remote.docs();
    } };
    await sync.round().catch(() => undefined);
    await sync.round();
    expect(sync.notes.size).toBe(1);
    expect(sync.unsynced.size).toBe(0);
    expect(b.server.replays).toBe(1);
  });
});

describe('a save during a step', () => {
  it('a save that lands while the note is being created is read on the next quick pass', async () => {
    const b = box({ Fresh: 'Alpha.\n' });
    const sync = b.make();
    b.server.hook = (point) => {
      if (point !== 'after-create') return;
      b.server.hook = undefined;
      writeFileSync(b.path('Fresh'), '# Fresh\n\nAlpha agentmid.\n');
    };
    await sync.round();
    await sync.round(true);
    const st = sync.noteOf(join('Fresh', 'Fresh.md'))!;
    expect(b.server.docs.get(st.docId)!.text).toContain('agentmid');
  });
});

describe('titles', () => {
  it('a rename in the app changes the title line only, never a heading in the body with the same words', async () => {
    const b = box({});
    mkdirSync(join(b.root, 'Plan'));
    writeFileSync(b.path('Plan'), '---\ntags: a\n---\n# Plan\n\nIntro.\n\n# Plan\n\nBody.\n');
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('Plan', 'Plan.md'))!;
    b.server.docs.get(st.docId)!.title = 'Roadmap';
    b.server.docs.get(st.docId)!.updatedAt += 100;
    await sync.syncNote(st);
    expect(b.file('Plan')).toBe('---\ntags: a\n---\n# Roadmap\n\nIntro.\n\n# Plan\n\nBody.\n');
    expect(withTitle('Intro.\n\n# Plan\n', 'X')).toBeNull();
  });

  it('a title with a line break stops the note', async () => {
    const b = box({ Plan: 'Intro.\n' });
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('Plan', 'Plan.md'))!;
    b.server.docs.get(st.docId)!.title = 'Plan\n\nInjected line';
    b.server.docs.get(st.docId)!.updatedAt += 100;
    await sync.syncNote(st);
    expect(st.stopped?.why).toMatch(/line break/);
    expect(b.file('Plan')).not.toContain('Injected');
  });

  it('a title both sides changed stays stopped until both titles match', async () => {
    const b = box({ Plan: 'Intro.\n' });
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('Plan', 'Plan.md'))!;
    writeFileSync(b.path('Plan'), '# Mac name\n\nIntro.\n');
    b.server.docs.get(st.docId)!.title = 'App name';
    b.server.docs.get(st.docId)!.updatedAt += 100;
    await sync.syncNote(st);
    expect(st.stopped?.why).toMatch(/renamed on both sides/);
    await sync.syncNote(st);
    expect(st.stopped, 'the texts match, the titles do not').toBeDefined();
    writeFileSync(b.path('Plan'), '# App name\n\nIntro.\n');
    await sync.syncNote(st);
    expect(st.stopped).toBeUndefined();
  });
});

describe('the scan', () => {
  it('a meta.json that cannot be read for a moment is not a deletion', async () => {
    const b = box({ Plan: 'Intro.\n' });
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('Plan', 'Plan.md'))!;
    const meta = join(b.root, 'Plan', 'meta.json');
    const good = readFileSync(meta, 'utf8');
    // Moss writing it in place.
    writeFileSync(meta, good.slice(0, 10));
    await sync.round();
    expect(st.gone).toBeUndefined();
    writeFileSync(meta, good);
    await sync.round();
    expect(st.gone).toBeUndefined();
  });

  it('two files with one id stay stopped until a complete scan finds only one', async () => {
    const b = box({ Plan: 'Intro.\n', Other: 'Else.\n' });
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('Plan', 'Plan.md'))!;
    cpSync(join(b.root, 'Plan'), join(b.root, 'Copy'), { recursive: true });
    renameSync(join(b.root, 'Copy', 'Plan.md'), join(b.root, 'Copy', 'Copy.md'));
    await sync.round();
    expect(st.stopped?.kind).toBe('twice');
    rmSync(join(b.root, 'Copy'), { recursive: true });
    // A folder the scan cannot read: the copy may be in it.
    chmodSync(join(b.root, 'Other'), 0o000);
    await sync.round();
    expect(st.stopped?.kind).toBe('twice');
    chmodSync(join(b.root, 'Other'), 0o755);
    await sync.round();
    await sync.round();
    expect(st.stopped).toBeUndefined();
  });
});

describe('limits', () => {
  it('more distinct lines than the line diff can tell apart is refused, never diffed wrong', () => {
    const a = Array.from({ length: 40_000 }, (_, i) => 'a' + i);
    const b = Array.from({ length: 40_000 }, (_, i) => 'b' + i);
    expect(() => lineDiff(a, b)).toThrow(TooManyLines);
  });

  it('a property is read as moss reads it: a quoted key is the same key', () => {
    expect(propertyClash('---\n"status": draft\n---\nA', '---\nstatus: done\n---\nA', '---\n\'status\': review\n---\nA')).toBe('status');
    expect(propertyClash('---\nstatus: draft\n---\nA', '---\nstatus: draft\ntags: x\n---\nA', '---\nstatus: review\n---\nA')).toBeNull();
  });

  it('a put-back check past its time limit makes the save a suggestion', () => {
    const known: Known[] = [{ file: 'a', server: 'a', from: 'adopt' }, { file: 'b', server: 'b', from: 'server' }];
    let t = 0;
    expect(putBacks(known, 'b', 'c', 30, 5, () => (t += 10))).toBe('over');
  });

  it('a note file with another name (a hard link) is not read', () => {
    const b = box({ A: 'one\n' });
    linkSync(b.path('A'), join(dir, 'outside.md'));
    expect(() => admitFile(b.root, join('A', 'A.md'), 1000)).toThrow(/hard link/);
  });
});

describe('the journal and the state', () => {
  it('a comments.json that changes as the app\'s comments are written leaves the agreement where it was, and both go up', async () => {
    const b = box({ Plan: 'Alpha one two.\n' });
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('Plan', 'Plan.md'))!;
    b.server.herComment(st.docId, 'h1', 'Her note', 'one');
    const remote = sync.remote;
    const side = join(b.root, 'Plan', 'comments.json');
    let once = true;
    sync.remote = { ...remote, moss: async (id) => {
      const out = await remote.moss(id);
      if (once) {
        once = false;
        writeFileSync(side, JSON.stringify({ a1: { text: 'Agent note', createdAt: 1, updatedAt: 1, source: 'agent' } }));
      }
      return out;
    } };
    await sync.syncNote(st);
    expect(st.agreedComments ?? '{}').toBe('{}');
    for (let i = 0; i < 3; i++) await sync.syncNote(st);
    const onServer = Object.keys(b.server.docs.get(st.docId)!.comments ?? {});
    expect(onServer.sort()).toEqual(['a1', 'h1']);
    expect(Object.keys(JSON.parse(readFileSync(side, 'utf8'))).sort()).toEqual(['a1', 'h1']);
  });

  it('a comment the server cannot take, in the file at the first copy, stays with its place through a pull', async () => {
    const b = box({});
    mkdirSync(join(b.root, 'Board'));
    writeFileSync(b.path('Board'), '# Board\n\nSome %%m:p1:start%%words%%m:p1:end%% here.\n');
    const entry = { text: 'On a photo', createdAt: 1, updatedAt: 1, source: 'user', imageUrl: 'assets/x.png' };
    writeFileSync(join(b.root, 'Board', 'comments.json'), JSON.stringify({ p1: entry }));
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('Board', 'Board.md'))!;
    expect(st.heldComments).toEqual(['p1']);
    b.server.her(st.docId, (t) => t.replace('here.', 'here, herwren.'));
    b.server.herComment(st.docId, 'h2', 'Hers', 'Some');
    await sync.syncNote(st);
    await sync.syncNote(st);
    expect(b.file('Board')).toContain('herwren');
    expect(b.file('Board')).toContain('%%m:p1:start%%words%%m:p1:end%%');
    expect(JSON.parse(readFileSync(join(b.root, 'Board', 'comments.json'), 'utf8')).p1).toEqual(entry);
  });

  it('state is written only when it changed, and the history is kept as differences', async () => {
    const big = Array.from({ length: 2000 }, (_, i) => 'Line ' + i + ' of a long note.').join('\n') + '\n';
    const b = box({ Long: big });
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('Long', 'Long.md'))!;
    for (let i = 0; i < 10; i++) {
      b.server.her(st.docId, (t) => t.replace('Line ' + i + ' ', 'Line ' + i + ' herw' + i + ' '));
      await sync.syncNote(st);
    }
    const path = join(b.stateDir, 'notes', st.docId + '.json');
    const size = lstatSync(path).size;
    expect(size, 'about two copies of the note, not twenty').toBeLessThan(big.length * 3);
    const at = lstatSync(path).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    await sync.syncNote(st);
    expect(lstatSync(path).mtimeMs, 'nothing changed, nothing written').toBe(at);
    const again = b.make();
    expect(again.notes.get(st.docId)!.known.map((k) => k.server)).toEqual(st.known.map((k) => k.server));
  });

  it('earlier versions go after 30 days; temporary files a stop left go at the start', () => {
    const v = new Versions(join(dir, 'state'));
    v.save('n', 'one');
    expect(v.prune(Date.now() + KEEP_VERSIONS_MS - 60_000)).toBe(0);
    expect(v.prune(Date.now() + KEEP_VERSIONS_MS + 60_000)).toBe(1);
    const b = box({ A: 'one\n' });
    writeFileSync(join(b.root, 'A', '.A.md.0123456789ab.tmp'), 'half');
    expect(cleanTemps(b.root, [join('A', 'A.md')])).toBe(1);
    expect(existsSync(join(b.root, 'A', '.A.md.0123456789ab.tmp'))).toBe(false);
  });
});

describe('the lock', () => {
  it('a lock from another boot is broken; a lock taken from under a writer is noticed', () => {
    const state = join(dir, 'state');
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'lock'), JSON.stringify({ pid: process.pid, boot: 'an-earlier-boot' }));
    const lock = lockFolder(state, dir);
    expect(lock.held()).toBe(true);
    expect(() => lockFolder(state, dir)).toThrow(/another notes sync/);
    writeFileSync(join(state, 'lock'), 'someone else');
    expect(lock.held()).toBe(false);
  });
});

describe('the service', () => {
  it('its own write does not set off another sync: a note as agreed costs no request', async () => {
    const b = box({ Diary: 'Alpha one two.\n' });
    const sync = b.make();
    const service = new NotesService({ sync, changes: async () => ({ docs: await sync.remote.docs(), next: 1 }) });
    await service.pass();
    await service.poll();
    const st = sync.noteOf(join('Diary', 'Diary.md'))!;
    let asked = 0;
    const remote = sync.remote;
    sync.remote = { ...remote, export: async (id) => (asked++, remote.export(id)), docs: async () => (asked++, remote.docs()) };
    await service.one(st);
    expect(asked).toBe(0);
  });

  it('a rate limit holds only the note that met it: another note\'s change from the app still reaches its file', async () => {
    const b = box({ Busy: 'Alpha.\n', Calm: 'Bravo.\n' });
    const sync = b.make();
    await sync.round();
    const busy = sync.noteOf(join('Busy', 'Busy.md'))!;
    const calm = sync.noteOf(join('Calm', 'Calm.md'))!;
    const remote = sync.remote;
    sync.remote = { ...remote, push: async () => { throw new RateLimited(60); }, pushMoss: async () => { throw new RateLimited(60); } };
    writeFileSync(b.path('Busy'), '# Busy\n\nAlpha agentedit.\n');
    b.server.her(calm.docId, (t) => t.replace('Bravo', 'Bravo herwren'));
    const service = new NotesService({ sync });
    await service.pass();
    expect(b.file('Calm')).toContain('herwren');
    expect(b.server.docs.get(busy.docId)!.text).not.toContain('agentedit');
    expect(busy.stopped).toBeUndefined();
  });

  it('asks every 2 seconds while anything changed in the last 5 minutes, every 10 otherwise', async () => {
    const b = box({ Diary: 'Alpha.\n' });
    const sync = b.make();
    await sync.round();
    let now = 0;
    const waits: number[] = [];
    const controller = new AbortController();
    const service = new NotesService({ sync, signal: controller.signal, now: () => now, changes: async () => ({ docs: new Map(), next: 1 }), sleep: async (ms) => {
      waits.push(ms);
      now += 4 * 60_000;
      if (waits.length === 3) controller.abort();
    } });
    await service.run();
    expect(waits).toEqual([2_000, 2_000, 10_000]);
  });

  it('a wait leaves no listener on the signal', async () => {
    const controller = new AbortController();
    for (let i = 0; i < 50; i++) await wait(0, controller.signal);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('a photo added in the app is never replaced by an unrelated local file of the same name', async () => {
    const b = box({});
    mkdirSync(join(b.root, 'Album', 'assets'), { recursive: true });
    writeFileSync(b.path('Album'), '# Album\n\nText.\n');
    const sync = b.make();
    const { held, client, calls } = assets();
    const service = new NotesService({ sync, client });
    await service.pass();
    const st = sync.noteOf(join('Album', 'Album.md'))!;
    // Her phone adds a photo; an unrelated file of that name was already in the folder.
    held.set(st.docId + '/photo.png', PNG);
    writeFileSync(join(b.root, 'Album', 'assets', 'photo.png'), Buffer.from('another picture'));
    b.server.her(st.docId, (t) => t + '\n![](assets/photo.png)\n');
    await service.pass();
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
    expect(held.get(st.docId + '/photo.png')).toEqual(PNG);
    expect(b.file('Album')).toContain('assets/photo.png');
    expect(st.mediaRefused?.[0]?.why).toMatch(/another file than the doc's picture/);
  });

  it('a changed picture alone goes up, under a name of its own; an unchanged one costs no request', async () => {
    const b = box({});
    mkdirSync(join(b.root, 'Album', 'assets'), { recursive: true });
    writeFileSync(join(b.root, 'Album', 'assets', 'p.png'), PNG);
    writeFileSync(b.path('Album'), '# Album\n\n![](assets/p.png)\n');
    const sync = b.make();
    const { held, client, calls } = assets();
    const service = new NotesService({ sync, client });
    await service.pass();
    const st = sync.noteOf(join('Album', 'Album.md'))!;
    expect(held.has(st.docId + '/p.png')).toBe(true);
    calls.length = 0;
    await service.pass(true);
    expect(calls).toEqual([]);
    writeFileSync(join(b.root, 'Album', 'assets', 'p.png'), Buffer.concat([PNG, Buffer.from('edit')]));
    await service.pass(true);
    expect(calls.some((c) => c.startsWith('POST'))).toBe(true);
    expect(b.file('Album')).toMatch(/assets\/p-[0-9a-f]{8}\.png/);
    expect(b.server.docs.get(st.docId)!.text).toMatch(/assets\/p-[0-9a-f]{8}\.png/);
  });

  it('nothing goes up for a stopped note, pictures included', async () => {
    const b = box({ Album: 'Text.\n' });
    const sync = b.make();
    const { client, calls } = assets();
    const service = new NotesService({ sync, client });
    await service.pass();
    const st = sync.noteOf(join('Album', 'Album.md'))!;
    await sync.stop(st, 'a test stop');
    mkdirSync(join(b.root, 'Album', 'assets'));
    writeFileSync(join(b.root, 'Album', 'assets', 'q.png'), PNG);
    writeFileSync(b.path('Album'), '# Album\n\nText.\n\n![](assets/q.png)\n');
    calls.length = 0;
    await service.pass();
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
  });

  it('before the first copy, a note changed since she confirmed the list stops it; a create that failed keeps it from being complete', async () => {
    const b = box({ Plan: 'Intro.\n' });
    const confirmed = new Map([[join('Plan', 'Plan.md'), 'a hash of other bytes']]);
    await expect(b.make({ confirmed }).round()).rejects.toThrow(/changed since you confirmed/);
    const sync = b.make();
    const remote = sync.remote;
    sync.remote = { ...remote, create: async () => { throw new Error('the network went away'); } };
    const log: string[] = [];
    const service = new NotesService({ sync, log: (l) => log.push(l) });
    await service.pass();
    expect(sync.retrying.size).toBe(1);
    expect(log.some((l) => l.startsWith('first copy complete'))).toBe(false);
    sync.remote = remote;
    await service.pass();
    expect(log.some((l) => l.startsWith('first copy complete'))).toBe(true);
  });
});
