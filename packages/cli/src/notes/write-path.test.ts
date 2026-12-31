// The notes sync's write path and its edges: the swap that moves the old file aside and links the new one in, the
// journal that puts a cut-short step right at the next start, identity before every send, agreement only after what
// was written reads back, and the cases the reviews named, each made to happen.
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, cpSync, existsSync, ftruncateSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApi } from '../api.ts';
import { contentName } from '../media.ts';
import { writeConfined } from '../workspace.ts';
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

describe('the second review', () => {
  const other = '00000000-0000-4000-8000-0000000000bb';

  it('a note put in place of another while its file is written never gets the words, nor gives its own', async () => {
    const b = box({ Garden: 'Alpha one two.\n' });
    let armed = false;
    const sync = b.make({ hook: (point) => {
      if (point !== 'before-write' || !armed) return;
      armed = false;
      writeFileSync(join(b.root, 'Garden', 'meta.json'), JSON.stringify({ id: other }));
      writeFileSync(b.path('Garden'), '# Garden\n\nnewcomer words.\n');
    } });
    await sync.round();
    const st = sync.noteOf(join('Garden', 'Garden.md'))!;
    b.server.her(st.docId, (t) => t.replace('two.', 'two herwren.'));
    armed = true;
    await sync.syncNote(st);
    await sync.round();
    await sync.round();
    expect(b.file('Garden')).toContain('newcomer');
    expect(b.file('Garden')).not.toContain('herwren');
    expect(b.server.docs.get(other)?.text ?? '').not.toContain('herwren');
    expect(b.server.docs.get(st.docId)!.text).not.toContain('newcomer');
  });

  it('a note whose folder another note took has no media step: the other\'s pictures go nowhere', async () => {
    const b = box({ Album: 'Text.\n' });
    const sync = b.make();
    const { held, client } = assets();
    const service = new NotesService({ sync, client });
    await service.pass();
    const st = sync.noteOf(join('Album', 'Album.md'))!;
    renameSync(join(b.root, 'Album'), join(dir, 'Album gone'));
    mkdirSync(join(b.root, 'Album', 'assets'), { recursive: true });
    writeFileSync(join(b.root, 'Album', 'meta.json'), JSON.stringify({ id: other }));
    writeFileSync(join(b.root, 'Album', 'assets', 'q.png'), PNG);
    writeFileSync(b.path('Album'), '# Album\n\n![](assets/q.png)\n');
    await service.one(st);
    expect(held.has(st.docId + '/q.png')).toBe(false);
  });

  it('a listing from before the copy in the app was replaced sends nothing to the new copy', async () => {
    const b = box({ Plan: 'Alpha one.\n' });
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('Plan', 'Plan.md'))!;
    const row = (await sync.remote.docs()).get(st.docId)!;
    b.server.docs.get(st.docId)!.createdAt += 1000;
    writeFileSync(b.path('Plan'), '# Plan\n\nAlpha one agentedit.\n');
    await sync.syncNote(st, row);
    expect(st.stopped?.why).toMatch(/replaced/);
    expect(b.server.docs.get(st.docId)!.text).not.toContain('agentedit');
  });

  it('a title changed in the app since the listing, and in the file, stops the note', async () => {
    const b = box({ Plan: 'Alpha one.\n' });
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('Plan', 'Plan.md'))!;
    const row = (await sync.remote.docs()).get(st.docId)!;
    const doc = b.server.docs.get(st.docId)!;
    doc.title = 'App name';
    doc.updatedAt += 1;
    writeFileSync(b.path('Plan'), '# File name\n\nAlpha one.\n');
    await sync.syncNote(st, row);
    expect(st.stopped?.why).toMatch(/renamed on both sides/);
    expect(b.server.docs.get(st.docId)!.title).toBe('App name');
  });

  it('a held comment stays when the sync stops after a suggestion and starts again', async () => {
    const b = box({});
    mkdirSync(join(b.root, 'Board'));
    writeFileSync(b.path('Board'), '# Board\n\nSome %%m:p1:start%%words%%m:p1:end%% here.\n\nLine two.\n');
    const entry = { text: 'On a photo', createdAt: 1, updatedAt: 1, source: 'user', imageUrl: 'assets/x.png' };
    writeFileSync(join(b.root, 'Board', 'comments.json'), JSON.stringify({ p1: entry }));
    let armed = false;
    const sync = b.make({});
    await sync.round();
    const st = sync.noteOf(join('Board', 'Board.md'))!;
    expect(st.heldComments).toEqual(['p1']);
    b.server.her(st.docId, (t) => t.replace('Line two.', 'Line two herwren.'));
    writeFileSync(b.path('Board'), '# Board\n\nSome %%m:p1:start%%words%%m:p1:end%% here.\n\nLine two agentedit.\n');
    b.server.hook = (point) => {
      if (point === 'after-suggest' && armed) {
        armed = false;
        throw new Stop('killed');
      }
    };
    armed = true;
    await sync.syncNote(st).catch(() => undefined);
    b.server.hook = undefined;
    const again = b.make();
    await again.round();
    await again.round();
    expect(JSON.parse(readFileSync(join(b.root, 'Board', 'comments.json'), 'utf8')).p1).toEqual(entry);
    expect(b.file('Board')).toContain('%%m:p1:start%%words%%m:p1:end%%');
  });

  it('an old save over a change to one of two repeated lines is a put-back, never taken silently', async () => {
    const body = '## North\n\nStatus: Pending\n\n## Middle\n\nStatus: Approved\n\n## South\n\nStatus: Pending\n';
    const b = box({ Board: body });
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('Board', 'Board.md'))!;
    const old = b.file('Board');
    b.server.her(st.docId, (t) => t.replace('Status: Pending', 'Status: Approved'));
    await sync.syncNote(st);
    expect(b.file('Board')).toMatch(/North\n\nStatus: Approved/);
    writeFileSync(b.path('Board'), old);
    await sync.syncNote(st);
    expect(b.server.docs.get(st.docId)!.text).toMatch(/North\n\nStatus: Approved/);
  });

  it('an app picture not on the server yet is never replaced by a local file of that name', async () => {
    const b = box({});
    mkdirSync(join(b.root, 'Album', 'assets'), { recursive: true });
    writeFileSync(b.path('Album'), '# Album\n\nText.\n');
    writeFileSync(join(b.root, 'Album', 'assets', 'p.png'), Buffer.from('an unrelated picture'));
    const sync = b.make();
    const { calls, client } = assets();
    const service = new NotesService({ sync, client });
    await service.pass();
    const st = sync.noteOf(join('Album', 'Album.md'))!;
    b.server.her(st.docId, (t) => t + '\n![](assets/p.png)\n');
    await service.pass();
    await service.pass();
    expect(calls.filter((c) => c.startsWith('POST'))).toEqual([]);
    expect(b.server.docs.get(st.docId)!.text).toContain('assets/p.png');
    expect(st.mediaRetry).toEqual(['p.png']);
  });

  it('a changed picture whose new name holds another file here is never pointed at on both sides', async () => {
    const b = box({});
    mkdirSync(join(b.root, 'Album', 'assets'), { recursive: true });
    writeFileSync(join(b.root, 'Album', 'assets', 'p.png'), PNG);
    writeFileSync(b.path('Album'), '# Album\n\n![](assets/p.png)\n');
    const sync = b.make();
    const { client } = assets();
    const service = new NotesService({ sync, client });
    await service.pass();
    const edited = Buffer.concat([PNG, Buffer.from('edit')]);
    writeFileSync(join(b.root, 'Album', 'assets', 'p.png'), edited);
    const up = contentName('p.png', createHash('sha256').update(edited).digest('hex'));
    writeFileSync(join(b.root, 'Album', 'assets', up), Buffer.from('another file'));
    await service.pass(true);
    await service.pass(true);
    const st = sync.noteOf(join('Album', 'Album.md'))!;
    expect(b.file('Album')).toContain('assets/p.png');
    expect(b.server.docs.get(st.docId)!.text).not.toContain(up);
  });

  it('two writes in one pass keep watching the first earlier file: a late save into it is the next save', async () => {
    const b = box({ Diary: 'Alpha one two.\n\nBravo three four.\n' });
    let now = 0;
    let first = '';
    const sync = b.make({ now: () => now, hook: (point) => {
      const st = [...sync.notes.values()][0];
      if (point === 'after-write' && st?.watch && !first) first = st.watch.aside;
    } });
    await sync.round();
    const st = sync.noteOf(join('Diary', 'Diary.md'))!;
    first = '';
    const doc = b.server.docs.get(st.docId)!;
    b.server.her(st.docId, (t) => t.replace('Bravo three', 'Bravo herwren three'));
    doc.title = 'Journal';
    await sync.syncNote(st);
    expect(b.file('Diary')).toContain('# Journal');
    expect(first).not.toBe('');
    writeFileSync(first, '# Diary\n\nAlpha one two agentlate.\n\nBravo three four.\n');
    now += 2_100;
    for (let i = 0; i < 3; i++) await sync.syncNote(st);
    expect(b.server.docs.get(st.docId)!.text).toContain('agentlate');
  });

  it('a program still writing into the earlier file is taken whole, not half', async () => {
    const b = box({ Diary: 'Alpha one two.\n\nBravo three four.\n' });
    let now = 0;
    let fd = -1;
    const sync = b.make({ now: () => now, hook: (point) => {
      if (point === 'before-write' && fd === -1) {
        fd = openSync(b.path('Diary'), 'r+');
        ftruncateSync(fd, 0);
        writeSync(fd, '# Diary\n\nAlpha one two agentfirst.\n');
      }
    } });
    await sync.round();
    const st = sync.noteOf(join('Diary', 'Diary.md'))!;
    b.server.her(st.docId, (t) => t.replace('Bravo three', 'Bravo herwren three'));
    await sync.syncNote(st);
    // It finishes a moment after the sync is done with the note.
    writeSync(fd, '\nBravo three four.\n\nCharlie agentsecond.\n');
    closeSync(fd);
    fd = -2;
    now += 2_100;
    for (let i = 0; i < 3; i++) await sync.syncNote(st);
    const server = b.server.docs.get(st.docId)!.text;
    expect(server).toContain('agentfirst');
    expect(server).toContain('agentsecond');
  });

  it('a pull that met a rate limit is not taken as seen: the retry brings it in', async () => {
    const b = box({ Plan: 'Alpha one.\n' });
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('Plan', 'Plan.md'))!;
    b.server.her(st.docId, (t) => t.replace('one.', 'one herwren.'));
    const row = (await sync.remote.docs()).get(st.docId)!;
    const remote = sync.remote;
    let limit = true;
    sync.remote = { ...remote, convert: async (f, m) => {
      if (limit) {
        limit = false;
        throw new RateLimited(1);
      }
      return remote.convert(f, m);
    } };
    await expect(sync.syncNote(st, row)).rejects.toThrow(/rate limited/);
    expect(sync.unchanged(st, row)).toBe(false);
    await sync.syncNote(st, row);
    expect(b.file('Plan')).toContain('herwren');
  });

  it('comments.json saved while the note is created is read on the next quick pass', async () => {
    const b = box({ Fresh: 'Alpha.\n' });
    const sync = b.make();
    b.server.hook = (point) => {
      if (point !== 'after-create') return;
      b.server.hook = undefined;
      writeFileSync(join(b.root, 'Fresh', 'comments.json'), JSON.stringify({ c1: { text: 'Later', createdAt: 1, updatedAt: 1, source: 'user' } }));
    };
    await sync.round();
    const st = sync.noteOf(join('Fresh', 'Fresh.md'))!;
    expect(sync.unchanged(st, (await sync.remote.docs()).get(st.docId))).toBe(false);
  });

  it('a picture the file named first stays the file\'s after a pull, and goes up when it arrives', async () => {
    const b = box({});
    mkdirSync(join(b.root, 'Album'), { recursive: true });
    writeFileSync(b.path('Album'), '# Album\n\nText.\n\n![](assets/late.png)\n');
    const sync = b.make();
    const { held, client } = assets();
    const service = new NotesService({ sync, client });
    await service.pass();
    const st = sync.noteOf(join('Album', 'Album.md'))!;
    expect(st.mediaAwaited).toEqual(['late.png']);
    b.server.her(st.docId, (t) => t.replace('Text.', 'Text, hers.'));
    await service.pass();
    expect(b.file('Album')).toBe('# Album\n\nText, hers.\n\n![](assets/late.png)\n');
    mkdirSync(join(b.root, 'Album', 'assets'));
    writeFileSync(join(b.root, 'Album', 'assets', 'late.png'), PNG);
    await service.pass(true);
    expect(held.get(st.docId + '/late.png')).toEqual(PNG);
    expect(b.server.docs.get(st.docId)!.text).toBe('Text, hers.\n\n![](assets/late.png)\n');
    expect(st.mediaRefused).toBeUndefined();
  });

  it('a picture the app names before the server has it is fetched once it is there, with no other edit; after a day it is listed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-03-01T10:00:00Z'));
      const b = box({});
      mkdirSync(join(b.root, 'Album'), { recursive: true });
      writeFileSync(b.path('Album'), '# Album\n\nText.\n');
      const sync = b.make({ now: () => Date.now() });
      const { held, client } = assets();
      const service = new NotesService({ sync, client });
      await service.pass();
      const st = sync.noteOf(join('Album', 'Album.md'))!;
      b.server.her(st.docId, (t) => t + '\n![](assets/p.png)\n');
      await service.pass();
      expect(b.file('Album')).toBe('# Album\n\nText.\n\n![](assets/p.png)\n');
      expect(st.mediaAwaited).toEqual(['p.png']);
      // The watch on the earlier file ends, and quick passes find nothing changed.
      vi.setSystemTime(new Date('2026-03-01T10:00:10Z'));
      await service.pass();
      await service.pass(true);
      expect(st.watch).toBeUndefined();
      // It reaches the server with no edit to the text.
      held.set(st.docId + '/p.png', PNG);
      vi.setSystemTime(new Date('2026-03-01T10:01:30Z'));
      await service.pass(true);
      expect(readFileSync(join(b.root, 'Album', 'assets', 'p.png'))).toEqual(PNG);
      expect(st.mediaAwaited).toBeUndefined();
      // Another that never arrives is listed after a day.
      b.server.her(st.docId, (t) => t + '\n![](assets/q.png)\n');
      await service.pass();
      expect(st.mediaAwaited).toEqual(['q.png']);
      vi.setSystemTime(new Date('2026-03-02T11:00:00Z'));
      await service.pass(true);
      expect(st.mediaAwaited).toBeUndefined();
      expect(st.mediaRefused?.map((r) => r.name)).toEqual(['q.png']);
      expect(b.file('Album')).toBe('# Album\n\nText.\n\n![](assets/p.png)\n\n![](assets/q.png)\n');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a picture the note uses that arrives after it is sent on a quick pass', async () => {
    const b = box({});
    mkdirSync(join(b.root, 'Album'), { recursive: true });
    writeFileSync(b.path('Album'), '# Album\n\n![](assets/late.png)\n');
    const sync = b.make();
    const { held, client } = assets();
    const service = new NotesService({ sync, client });
    await service.pass();
    const st = sync.noteOf(join('Album', 'Album.md'))!;
    expect(st.mediaAwaited).toEqual(['late.png']);
    mkdirSync(join(b.root, 'Album', 'assets'));
    writeFileSync(join(b.root, 'Album', 'assets', 'late.png'), PNG);
    await service.pass(true);
    expect(held.has(st.docId + '/late.png')).toBe(true);
  });

  it('a file written where none was expected never replaces one that appeared', () => {
    const b = box({ A: 'one\n' });
    writeFileSync(join(b.root, 'A', 'comments.json'), '{"mine":1}');
    expect(() => writeConfined(b.root, join('A', 'comments.json'), Buffer.from('{}'), null)).toThrow(/changed/);
    expect(readFileSync(join(b.root, 'A', 'comments.json'), 'utf8')).toBe('{"mine":1}');
    expect(() => writeConfined(b.root, join('A', 'comments.json'), Buffer.from('{}'), 'another hash')).toThrow(/changed/);
    expect(readFileSync(join(b.root, 'A', 'comments.json'), 'utf8')).toBe('{"mine":1}');
  });

  it('a create sent again goes with the words it first went with; the later save goes up after it', async () => {
    const b = box({ Fresh: 'Alpha.\n' });
    const sync = b.make();
    const remote = sync.remote;
    const sent: string[] = [];
    let drop = true;
    sync.remote = { ...remote, create: async (id, input, op) => {
      sent.push(input.markdown);
      const made = await remote.create(id, input, op);
      if (drop) {
        drop = false;
        throw new Error('the network went away');
      }
      return made;
    } };
    await sync.round().catch(() => undefined);
    writeFileSync(b.path('Fresh'), '# Fresh\n\nAlpha agentlater.\n');
    await sync.round();
    await sync.round();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    const st = sync.noteOf(join('Fresh', 'Fresh.md'))!;
    expect(b.server.docs.get(st.docId)!.text).toContain('agentlater');
  });

  it('before the first copy, a note already copied that changed since she confirmed it stops the copy', async () => {
    const b = box({ Plan: 'Intro.\n' });
    const confirmed = new Map([[join('Plan', 'Plan.md'), createHash('sha256').update(readFileSync(b.path('Plan'))).digest('hex')]]);
    const sync = b.make({ confirmed });
    await sync.round();
    writeFileSync(b.path('Plan'), '# Plan\n\nIntro agentedit.\n');
    await expect(sync.round()).rejects.toThrow(/changed since you confirmed/);
    const st = sync.noteOf(join('Plan', 'Plan.md'))!;
    expect(b.server.docs.get(st.docId)!.text).not.toContain('agentedit');
  });
});

describe('the first review', () => {
  it('a late save found at the next start goes up against what it was made on: her edit stays, no suggestion undoes it', async () => {
    const b = box({ Diary: 'Alpha one two.\n\nBravo three four.\n' });
    let armed = false;
    const sync = b.make({ hook: (point) => {
      if (point === 'after-write' && armed) {
        armed = false;
        throw new Stop('killed');
      }
    } });
    await sync.round();
    const st = sync.noteOf(join('Diary', 'Diary.md'))!;
    b.server.her(st.docId, (t) => t.replace('Bravo three', 'Bravo herwren three'));
    armed = true;
    await sync.syncNote(st).catch(() => undefined);
    writeFileSync(st.watch!.aside, '# Diary\n\nAlpha one two agentlate.\n\nBravo three four.\n');
    const again = b.make();
    for (let i = 0; i < 3; i++) await again.round();
    const server = b.server.docs.get(st.docId)!.text;
    expect(server).toContain('agentlate');
    expect(server).toContain('herwren');
    expect(b.server.listText(st.docId)).toBe('');
  });

  it('a save that comes in as the sync rewrites picture names stays in the file, and the note goes on', async () => {
    const b = box({});
    mkdirSync(join(b.root, 'Album', 'assets'), { recursive: true });
    writeFileSync(join(b.root, 'Album', 'assets', 'p.png'), PNG);
    writeFileSync(b.path('Album'), '# Album\n\nAlpha one.\n\n![](assets/p.png)\n');
    let now = 0;
    let armed = false;
    const sync = b.make({ now: () => now, hook: (point) => {
      if (point !== 'before-write' || !armed) return;
      armed = false;
      writeFileSync(b.path('Album') + '.x', readFileSync(b.path('Album'), 'utf8').replace('one.', 'one herlast.'));
      renameSync(b.path('Album') + '.x', b.path('Album'));
    } });
    const { client } = assets();
    const service = new NotesService({ sync, client });
    await service.pass();
    const st = sync.noteOf(join('Album', 'Album.md'))!;
    writeFileSync(join(b.root, 'Album', 'assets', 'p.png'), Buffer.concat([PNG, Buffer.from('edit')]));
    armed = true;
    await service.pass(true);
    now += 2_100;
    await service.pass(true);
    await service.pass(true);
    expect(st.stopped).toBeUndefined();
    expect(b.file('Album')).toContain('herlast');
    expect(b.server.docs.get(st.docId)!.text).toContain('herlast');
  });

  it('an old save over a paragraph she moved in the app is a put-back, never taken silently', async () => {
    const b = box({ List: 'one\n\ntwo\n\nthree\n' });
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('List', 'List.md'))!;
    const old = b.file('List');
    b.server.her(st.docId, () => 'three\n\none\n\ntwo\n');
    await sync.syncNote(st);
    expect(b.file('List')).toContain('three\n\none');
    writeFileSync(b.path('List'), old);
    await sync.syncNote(st);
    // Her order stays whole on the server: the paragraph is neither lost nor doubled.
    expect(b.server.docs.get(st.docId)!.text).toBe('three\n\none\n\ntwo\n');
  });

  it('a note renamed while its earlier file is watched gets no stale copy back under its old name', async () => {
    const b = box({ Diary: 'Alpha one two.\n' });
    let now = 0;
    const sync = b.make({ now: () => now });
    await sync.round();
    const st = sync.noteOf(join('Diary', 'Diary.md'))!;
    b.server.her(st.docId, (t) => t.replace('two.', 'two herwren.'));
    await sync.syncNote(st);
    expect(st.watch).toBeDefined();
    renameSync(join(b.root, 'Diary'), join(b.root, 'Journal'));
    renameSync(join(b.root, 'Journal', 'Diary.md'), join(b.root, 'Journal', 'Journal.md'));
    now += 2_100;
    await sync.round();
    await sync.round();
    expect(existsSync(join(b.root, 'Journal', 'Diary.md'))).toBe(false);
    expect(readdirSync(join(b.root, 'Journal')).filter((n) => n.endsWith('.aside'))).toEqual([]);
  });
});

describe('layout', () => {
  // A converter that writes Markdown its own way, as the server's does: an escaped underscore, a blank line before a
  // table, - for bullets, one blank line between blocks, no newline at the end.
  const canon = (t: string) => t.replace(/(?<!\\)_/g, '\\_').replace(/^([^|\n].*)\n(\| )/m, '$1\n\n$2').replace(/^\* /gm, '- ').replace(/\n{3,}/g, '\n\n').trimEnd();
  // The app's editor exports the same note another way: no escape, no blank line before a table, no final newline.
  const respell = (t: string) => t.replace(/\\_/g, '_').replace(/\n\n\| a/, '\n| a').trimEnd();
  const NOTE = '# Field\n\nThe snake\\_case name.\nA table:\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n\n* first\n* second\n\nLast line';
  const layoutBox = () => {
    const b = box({});
    mkdirSync(join(b.root, 'Field'));
    writeFileSync(b.path('Field'), NOTE);
    const sync = b.make();
    const remote = sync.remote;
    sync.remote = { ...remote, convert: async (f, m) => canon(await remote.convert(f, m)) };
    return { b, sync };
  };

  it('an app edit whose export re-spells lines nobody touched writes only the changed line, in the file\'s own spelling', async () => {
    const { b, sync } = layoutBox();
    await sync.round();
    const st = sync.noteOf(join('Field', 'Field.md'))!;
    b.server.her(st.docId, (t) => respell(t).replace(/[-*] second/, '- second herwren'));
    await sync.syncNote(st);
    await sync.syncNote(st);
    expect(st.stopped).toBeUndefined();
    expect(b.server.listText(st.docId)).toBe('');
    // The changed line comes in the server's spelling; every other line keeps the file's.
    expect(b.file('Field')).toBe(NOTE.replace('* second', '- second herwren'));
  });

  it('her edit in a passage with old-style comment markers is written in, and the markers stay on their words', async () => {
    const b = box({});
    mkdirSync(join(b.root, 'Old'));
    writeFileSync(b.path('Old'), '# Old\n\nBeans {%c:c1%}in April{%/c%} and peas.\n\nLast line.\n');
    const sync = b.make();
    await sync.round();
    const st = sync.noteOf(join('Old', 'Old.md'))!;
    b.server.her(st.docId, (t) => t.replace('and peas', 'and herwren peas'));
    await sync.syncNote(st);
    await sync.syncNote(st);
    expect(st.stopped).toBeUndefined();
    expect(b.server.listText(st.docId)).toBe('');
    expect(b.file('Old')).toBe('# Old\n\nBeans {%c:c1%}in April{%/c%} and herwren peas.\n\nLast line.\n');
  });

  it('a change that is layout alone, on either side, never stops the note and is never a suggestion', async () => {
    const { b, sync } = layoutBox();
    await sync.round();
    const st = sync.noteOf(join('Field', 'Field.md'))!;
    b.server.her(st.docId, respell);
    await sync.syncNote(st);
    expect(b.file('Field')).toBe(NOTE);
    // And the file's own re-spelling (an editor that writes - for bullets) sends nothing.
    writeFileSync(b.path('Field'), NOTE.replace(/^\* /gm, '- '));
    const before = b.server.docs.get(st.docId)!.text;
    await sync.syncNote(st);
    expect(st.stopped).toBeUndefined();
    expect(b.server.listText(st.docId)).toBe('');
    expect(b.server.docs.get(st.docId)!.text).toBe(before);
  });

  it('an agent edit after a re-spelled pull goes up as that edit alone, with no suggestion', async () => {
    const { b, sync } = layoutBox();
    await sync.round();
    const st = sync.noteOf(join('Field', 'Field.md'))!;
    b.server.her(st.docId, (t) => respell(t).replace(/[-*] first/, '- first herwren'));
    await sync.syncNote(st);
    const pulled = b.server.docs.get(st.docId)!.text;
    writeFileSync(b.path('Field'), b.file('Field').replace('Last line', 'Last line agentedit'));
    await sync.syncNote(st);
    await sync.syncNote(st);
    expect(st.stopped).toBeUndefined();
    expect(b.server.listText(st.docId)).toBe('');
    const server = b.server.docs.get(st.docId)!.text;
    expect(server).toBe(pulled.replace('Last line', 'Last line agentedit'));
    expect(b.file('Field')).toBe(NOTE.replace('* first', '- first herwren').replace('Last line', 'Last line agentedit'));
  });
});

describe('pushes in the server\'s spelling', () => {
  // The server's push route stores what it is sent and refuses a block that would be stored differently: a push of a
  // file whose Markdown is not in the server's own form is refused, unless the push carries the converted text.
  const notes = [
    '# Table after a line\n\nThe list of parts:\n| Part | Count |\n| --- | --- |\n| Bolt | 4 |\n\nLast line here.\n',
    '# Plain code fence\n\nBefore the code.\n\n```\nlet a = 1\n```\n\nLast line here.\n',
    '# Table no gap after\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\nLast line here.\n',
  ];
  const strict = (t: string) => t.replace(/^([^|\n].*)\n(\| )/m, '$1\n\n$2').replace(/^```\n(?=[^\n`])/m, '```plaintext\n').replace(/^(\|.*)\n([^|\n])/m, '$1\n\n$2');
  for (const note of notes) {
    it('an agent save to "' + note.split('\n')[0] + '" lands, and nothing else of the note changes', async () => {
      const title = note.split('\n')[0]!.slice(2);
      const b = box({});
      mkdirSync(join(b.root, title));
      writeFileSync(b.path(title), note);
      const sync = b.make();
      const remote = sync.remote;
      const convert = async (f: string, m: boolean) => strict(await remote.convert(f, m));
      const refuse = (next: string) => {
        const clean = next.replace(/%%m:[^%\n]+%%/g, '');
        return clean !== strict(clean);
      };
      sync.remote = {
        ...remote, convert,
        // A create stores the note in the server's form, as the real one does.
        create: async (id, input, op) => {
          const made = await remote.create(id, input, op);
          if (made === 'taken') return made;
          b.server.docs.get(id)!.text = strict(b.server.docs.get(id)!.text);
          return { ...made, content: strict(made.content) };
        },
        push: async (id, base, next, op) => (refuse(next) ? { ok: false, reason: 'push-unverified' } as never : remote.push(id, base, next, op)),
        pushMoss: async (id, input) => (refuse(input.next) ? { ok: false, reason: 'push-unverified' } as never : remote.pushMoss(id, input)),
      };
      await sync.round();
      const st = sync.noteOf(join(title, title + '.md'))!;
      const before = b.server.docs.get(st.docId)!.text;
      writeFileSync(b.path(title), note.replace('Last line here.', 'Last line here, agent.'));
      await sync.syncNote(st);
      await sync.syncNote(st);
      expect(st.stopped).toBeUndefined();
      expect(b.server.listText(st.docId)).toBe('');
      expect(b.server.docs.get(st.docId)!.text).toBe(before.replace('Last line here.', 'Last line here, agent.'));
      expect(b.file(title)).toBe(note.replace('Last line here.', 'Last line here, agent.'));
    });
  }
});
