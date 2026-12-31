// The note's comments.json and markers through the notes sync: each case of the rule, on the in-memory server. A push
// carries the file's comments.json, the agreed one and the marked text; the answer is agreed and written back over what
// was read; what the server cannot take stays in the file; a missing or unreadable file drops nothing.
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stable, withServerMarkers } from './comments.ts';
import { MemoryServer } from './memory-remote.ts';
import { NotesSync, type NoteState } from './service.ts';
import { NotesService } from './service-loop.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mm-notes-comments-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const entry = (text: string, extra: Record<string, unknown> = {}) => ({ text, createdAt: 1767225600000, updatedAt: 1767225600000, source: 'user', ...extra });

async function box(body: string, comments?: Record<string, unknown>) {
  const root = join(dir, 'notes');
  mkdirSync(join(root, 'Plot'), { recursive: true });
  const path = join(root, 'Plot', 'Plot.md');
  const side = join(root, 'Plot', 'comments.json');
  writeFileSync(path, '# Plot\n\n' + body);
  if (comments) writeFileSync(side, JSON.stringify(comments, null, 2));
  const server = new MemoryServer();
  const sync = new NotesSync({ root, stateDir: join(dir, 'state'), remote: server.remote() });
  await sync.round();
  const st = sync.noteOf(join('Plot', 'Plot.md'))!;
  let tick = Date.now() / 1000 + 2;
  return {
    server, sync, st, path, side,
    doc: () => server.docs.get(st.docId)!,
    file: () => readFileSync(path, 'utf8'),
    sidecar: () => JSON.parse(readFileSync(side, 'utf8')) as Record<string, Record<string, unknown>>,
    save: (text: string, c?: Record<string, unknown>) => {
      writeFileSync(path, text);
      if (c) writeFileSync(side, JSON.stringify(c, null, 2));
      tick += 2;
      utimesSync(path, tick, tick);
    },
    pass: async (st: NoteState) => {
      await sync.syncNote(st);
      await sync.syncNote(st);
    },
  };
}

describe('comments ride the push', () => {
  it('a comment saved with a late save into the earlier file goes up with its markers, on its words', async () => {
    const root = join(dir, 'notes');
    mkdirSync(join(root, 'Plot'), { recursive: true });
    const path = join(root, 'Plot', 'Plot.md');
    writeFileSync(path, '# Plot\n\nBeans in April.\n\nPeas in May.\n');
    const server = new MemoryServer();
    let now = 1_000;
    const sync = new NotesSync({ root, stateDir: join(dir, 'state'), remote: server.remote(), now: () => now });
    await sync.round();
    const st = sync.noteOf(join('Plot', 'Plot.md'))!;
    server.her(st.docId, (t) => t.replace('Peas in May', 'Peas in late May'));
    await sync.syncNote(st);
    expect(st.watch).toBeDefined();
    // A program still holding the earlier file saves a comment into it, and comments.json beside it.
    writeFileSync(st.watch!.aside, '# Plot\n\nBeans in %%m:c1:start%%April%%m:c1:end%%.\n\nPeas in May.\n');
    writeFileSync(join(root, 'Plot', 'comments.json'), JSON.stringify({ c1: entry('Too early?') }, null, 2));
    now += 500;
    await sync.syncNote(st);
    now += 2_500;
    for (let i = 0; i < 3; i++) await sync.syncNote(st);
    const doc = server.docs.get(st.docId)!;
    expect(doc.text).toBe('Beans in April.\n\nPeas in late May.\n');
    expect(doc.comments).toEqual({ c1: entry('Too early?') });
    expect(doc.markers?.map((m) => doc.text.slice(0, m.at) + '|' + m.token)).toEqual(['Beans in |%%m:c1:start%%', 'Beans in April|%%m:c1:end%%']);
    expect(readFileSync(path, 'utf8')).toBe('# Plot\n\nBeans in %%m:c1:start%%April%%m:c1:end%%.\n\nPeas in late May.\n');
    expect(st.stopped).toBeUndefined();
  });

  it('her comment that could not be written into comments.json is fetched again on the next pass', async () => {
    const b = await box('Beans in April.\n\nPeas in May.\n');
    await b.sync.round(true);
    b.server.herComment(b.st.docId, 'h1', 'Plant more', 'Peas');
    // The folder takes no writes for a moment.
    chmodSync(join(b.side, '..'), 0o555);
    try {
      await b.sync.round(true);
    } finally {
      chmodSync(join(b.side, '..'), 0o755);
    }
    expect(existsSync(b.side)).toBe(false);
    await b.sync.round(true);
    expect(b.sidecar()).toEqual({ h1: { text: 'Plant more', createdAt: 1, updatedAt: 1, source: 'user' } });
    expect(b.file()).toBe('# Plot\n\nBeans in April.\n\n%%m:h1:start%%Peas%%m:h1:end%% in May.\n');
  });

  it('a comment added in the file lands on its words, and the server\'s copy is agreed', async () => {
    const b = await box('Beans in April.\n\nPeas in May.\n');
    b.save('# Plot\n\nBeans in %%m:c1:start%%April%%m:c1:end%%.\n\nPeas in May.\n', { c1: entry('Too early?') });
    await b.pass(b.st);
    expect(b.doc().comments).toEqual({ c1: entry('Too early?') });
    expect(b.doc().text).toBe('Beans in April.\n\nPeas in May.\n');
    expect(b.st.agreedComments).toBe(stable({ c1: entry('Too early?') }));
    expect(b.st.stopped).toBeUndefined();
  });

  it('her comment in the app reaches comments.json, and its markers the file\'s own text', async () => {
    const b = await box('Beans  in April.\n\nPeas in May.\n');
    b.server.herComment(b.st.docId, 'h1', 'Plant more', 'Peas');
    b.server.her(b.st.docId, (t) => t.replace('May.', 'May, then June.'));
    await b.pass(b.st);
    expect(b.sidecar()).toEqual({ h1: { text: 'Plant more', createdAt: 1, updatedAt: 1, source: 'user' } });
    expect(b.file(), 'the file keeps its own spacing').toBe('# Plot\n\nBeans  in April.\n\n%%m:h1:start%%Peas%%m:h1:end%% in May, then June.\n');
  });

  it('a comment left in the app, with no edit to the text, reaches comments.json and the file on a quick pass', async () => {
    const b = await box('Beans in April.\n\nPeas in May.\n');
    await b.sync.round(true);
    const text = b.doc().text;
    const updatedAt = b.doc().updatedAt;
    b.server.herComment(b.st.docId, 'h1', 'Plant more', 'Peas');
    await b.sync.round(true);
    expect(b.doc().text).toBe(text);
    expect(b.doc().updatedAt, 'the note does not look edited').toBe(updatedAt);
    expect(b.sidecar()).toEqual({ h1: { text: 'Plant more', createdAt: 1, updatedAt: 1, source: 'user' } });
    expect(b.file()).toBe('# Plot\n\nBeans in April.\n\n%%m:h1:start%%Peas%%m:h1:end%% in May.\n');
  });

  it('the running service picks up a comment left in the app from the changed-since listing alone', async () => {
    const b = await box('Beans in April.\n\nPeas in May.\n');
    const service = new NotesService({ sync: b.sync, debounceMs: 0 });
    await service.poll();
    b.server.herComment(b.st.docId, 'h1', 'Plant more', 'Peas');
    await service.poll();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await service.idle();
    expect(b.sidecar()).toHaveProperty('h1');
  });

  it('a missing comments.json drops nothing, and the server\'s copy comes back', async () => {
    const b = await box('Beans in %%m:c1:start%%April%%m:c1:end%%.\n', { c1: entry('Too early?') });
    unlinkSync(b.side);
    b.save(b.file().replace('April', 'April, maybe'));
    await b.pass(b.st);
    expect(b.doc().comments).toHaveProperty('c1');
    expect(b.sidecar()).toEqual({ c1: entry('Too early?') });
  });

  it('an entry with a picture is held: left out on the server, kept in the file, and its markers stay', async () => {
    const b = await box('Beans in April.\n');
    const pic = entry('See this', { imageUrl: 'assets/a.png' });
    b.save('# Plot\n\nBeans in %%m:p1:start%%April%%m:p1:end%%.\n', { p1: pic });
    await b.pass(b.st);
    expect(b.doc().comments).not.toHaveProperty('p1');
    expect(b.st.heldComments).toEqual(['p1']);
    // Her edit, read back as a pull: the held entry and its markers stay in the file.
    b.server.her(b.st.docId, (t) => t + '\nPeas in May.\n');
    await b.pass(b.st);
    expect(b.sidecar()).toEqual({ p1: pic });
    expect(b.file()).toContain('%%m:p1:start%%April%%m:p1:end%%');
    expect(b.file()).toContain('Peas in May.');
  });

  it('held comments on words, on a photo and over another comment keep their places through a push and a pull that change nothing', async () => {
    const b = await box('Beans in April.\n\nPeas in May.\n\n![shot](assets/a.png)\n');
    const pic = (text: string) => entry(text, { imageUrl: 'assets/b.png' });
    const comments = { c1: entry('Too early?'), w1: pic('See this'), ph: pic('Better light'), ov: pic('Both of these') };
    const text = '# Plot\n\nBeans %%m:ov:start%%in %%m:ov:end%%%%m:ov,c1:start%%April%%m:ov,c1:end%%.\n\n'
      + '%%m:w1:start%%Peas%%m:w1:end%% in May.\n\n%%m:ph:start%%\n![shot](assets/a.png)\n%%m:ph:end%%\n';
    b.save(text, comments);
    const side = readFileSync(b.side);
    await b.pass(b.st);
    expect(b.doc().comments).toEqual({ c1: entry('Too early?') });
    expect([...(b.st.heldComments ?? [])].sort()).toEqual(['ov', 'ph', 'w1']);
    expect(b.file(), 'the push wrote the file back as it was').toBe(text);
    expect(readFileSync(b.side)).toEqual(side);
    // A pull that changes nothing: the server's comments time moves, its files do not.
    b.doc().commentsAt = (b.doc().commentsAt ?? 0) + 100;
    await b.pass(b.st);
    expect(b.file(), 'the pull wrote the file back as it was').toBe(text);
    expect(b.sidecar()).toEqual(comments);
  });

  it('while a comment is held, her comment from the app still reaches the file, and the held one stays', async () => {
    const b = await box('Beans in April.\n\nPeas in May.\n\n![shot](assets/a.png)\n');
    const pic = (text: string) => entry(text, { imageUrl: 'assets/b.png' });
    b.save('# Plot\n\nBeans in %%m:w1:start%%April%%m:w1:end%%.\n\nPeas in May.\n\n%%m:ph:start%%\n![shot](assets/a.png)\n%%m:ph:end%%\n', { w1: pic('See this'), ph: pic('Better light') });
    await b.pass(b.st);
    b.server.herComment(b.st.docId, 'h1', 'Plant more', 'Peas');
    await b.pass(b.st);
    expect(Object.keys(b.sidecar()).sort()).toEqual(['h1', 'ph', 'w1']);
    expect(b.file()).toBe('# Plot\n\nBeans in %%m:w1:start%%April%%m:w1:end%%.\n\n%%m:h1:start%%Peas%%m:h1:end%% in May.\n\n%%m:ph:start%%\n![shot](assets/a.png)\n%%m:ph:end%%\n');
  });

  it('a quick pass sees a change to comments.json alone, and an unchanged pass sends nothing', async () => {
    const b = await box('Beans in %%m:c1:start%%April%%m:c1:end%%.\n', { c1: entry('Too early?') });
    await b.sync.round(true);
    const ops = b.server.ops.size;
    await b.sync.round(true);
    expect(b.server.ops.size, 'nothing changed, nothing sent').toBe(ops);
    writeFileSync(b.side, JSON.stringify({ c1: entry('Too early?', { resolvedAt: 1767225700000 }) }, null, 2));
    await b.sync.round(true);
    expect(b.doc().comments?.c1).toHaveProperty('resolvedAt');
    await b.sync.round(true);
    let exports = 0;
    b.server.hook = (point) => {
      if (point === 'after-export') exports++;
    };
    await b.sync.round(true);
    await b.sync.round(true);
    expect(exports, 'once agreed, a quick pass does not look at the note').toBe(0);
  });

  it('a damaged record of the agreed comments stops the note', async () => {
    const b = await box('Beans in April.\n');
    b.st.agreedComments = '{"c1":';
    b.save(b.file().replace('April', 'May'));
    await b.sync.syncNote(b.st);
    expect(b.st.stopped?.why).toMatch(/comments both sides last agreed on/);
    expect(b.doc().text).toBe('Beans in April.\n');
  });

  it('a comments.json the gate refuses (a link) drops nothing and is never written over', async () => {
    const b = await box('Beans in April.\n\nPeas in May.\n');
    const elsewhere = join(dir, 'elsewhere.json');
    writeFileSync(elsewhere, '{}');
    symlinkSync(elsewhere, b.side);
    b.server.herComment(b.st.docId, 'h1', 'Plant more', 'Peas');
    b.server.her(b.st.docId, (t) => t.replace('May.', 'June.'));
    await b.pass(b.st);
    expect(lstatSync(b.side).isSymbolicLink()).toBe(true);
    expect(readFileSync(elsewhere, 'utf8')).toBe('{}');
    expect(b.doc().comments).toHaveProperty('h1');
    expect(b.file()).toContain('June.');
  });

  it('a comments.json that is not a JSON object drops nothing, is never written over, and the file keeps its markers', async () => {
    // The server never had c1: the file's comments.json was cut short before the first copy.
    const b = await box('Beans in %%m:c1:start%%April%%m:c1:end%%.\n\nPeas in May.\n');
    writeFileSync(b.side, '{"c1": {"text": "half a sa');
    b.server.herComment(b.st.docId, 'h1', 'Plant more', 'Peas');
    b.server.her(b.st.docId, (t) => t.replace('May.', 'June.'));
    await b.pass(b.st);
    expect(readFileSync(b.side, 'utf8')).toBe('{"c1": {"text": "half a sa');
    expect(b.doc().comments).toHaveProperty('h1');
    expect(b.file()).toContain('%%m:c1:start%%April%%m:c1:end%%');
  });

  it('a put-back goes up as clean text; its new thread goes up with the next pass, on its words', async () => {
    const b = await box('Beans in April.\n\nPeas in May.\n');
    const st = b.st;
    const old = b.file();
    b.save(old.replace('April', 'March'));
    await b.pass(st);
    // An older copy comes back (a backup): its passage is put back, and it brings a new comment.
    writeFileSync(b.path, '# Plot\n\nBeans in April.\n\n%%m:c2:start%%Peas%%m:c2:end%% in May.\n');
    writeFileSync(b.side, JSON.stringify({ c2: entry('Water daily') }, null, 2));
    utimesSync(b.path, 1, 1);
    await b.pass(st);
    expect(b.doc().comments).toHaveProperty('c2');
    expect(b.sidecar()).toHaveProperty('c2');
    expect(b.doc().markers?.map((mk) => mk.token)).toEqual(['%%m:c2:start%%', '%%m:c2:end%%']);
    expect(existsSync(b.side)).toBe(true);
  });
});

// The server's files after comments made in the app: one on a photo in its own paragraph, one on a photo in a table
// cell, and two on words beside them, as the server answers them (block markers on lines of their own).
const BOARD = 'A mood board.\n\n![The site](assets/site.png)\n\nSome words to comment on.\n\n| Room | Look |\n| --- | --- |\n| Hall | ![The tiles](assets/tiles.png) |\n\nLast words.';
const her = (text: string) => ({ text, createdAt: 1798708964, updatedAt: 1798708964, source: 'user' });
const SERVED = {
  text: "A %%m:h3:start%%mood board%%m:h3:end%%.\n\n%%m:h1:start%%\n![The site](assets/site.png)\n%%m:h1:end%%\n\nSome %%m:h2:start%%words to comment%%m:h2:end%% on.\n\n| Room | Look |\n| --- | --- |\n| Hall | ![The tiles](assets/tiles.png) |\n\nLast words.",
  comments: { h1: her('Better light'), h2: her('Which words?'), h3: her('Mood!'), h4: her('Too blue') },
  base: BOARD,
  contentHash: "f5ed37362ace5236943d569057391a54e2732917aa76d63854701d834ddc5874",
};

describe('a comment on a photo made in the app', () => {
  it('reads the server\'s block markers, so the photo\'s comment gets its place in the file beside the others', () => {
    const file = '# Board\n\n' + BOARD + '\n';
    const next = withServerMarkers(file, SERVED);
    expect(next).toBe('# Board\n\nA %%m:h3:start%%mood board%%m:h3:end%%.\n\n%%m:h1:start%%\n![The site](assets/site.png)\n%%m:h1:end%%\n\n'
      + 'Some %%m:h2:start%%words to comment%%m:h2:end%% on.\n\n| Room | Look |\n| --- | --- |\n| Hall | ![The tiles](assets/tiles.png) |\n\nLast words.\n');
    expect(withServerMarkers(next!, SERVED), 'read again, nothing changes').toBe(next);
  });

  it('keeps the file\'s own spacing and a held comment beside the photo\'s', () => {
    const file = '# Board\n\nA mood   board.\n\n![The site](assets/site.png)\n\n%%m:w1:start%%Some%%m:w1:end%% words to comment on.\n\n| Room | Look |\n| --- | --- |\n| Hall | ![The tiles](assets/tiles.png) |\n\nLast words.\n';
    const next = withServerMarkers(file, { ...SERVED, text: SERVED.text.replace('A %%m:h3:start%%mood board%%m:h3:end%%', 'A mood board') }, new Set(['w1']));
    expect(next).toBe('# Board\n\nA mood   board.\n\n%%m:h1:start%%\n![The site](assets/site.png)\n%%m:h1:end%%\n\n%%m:w1:start%%Some%%m:w1:end%% %%m:h2:start%%words to comment%%m:h2:end%% on.\n\n| Room | Look |\n| --- | --- |\n| Hall | ![The tiles](assets/tiles.png) |\n\nLast words.\n');
  });

  it('through the sync: the file gets the markers, comments.json every comment, the one in a table cell with no markers', async () => {
    const root = join(dir, 'notes');
    mkdirSync(join(root, 'Board'), { recursive: true });
    const path = join(root, 'Board', 'Board.md');
    writeFileSync(path, '# Board\n\n' + BOARD + '\n');
    const server = new MemoryServer();
    const remote = server.remote();
    let served: typeof SERVED | null = null;
    const sync = new NotesSync({ root, stateDir: join(dir, 'state'), remote: { ...remote, moss: async (id) => served ?? remote.moss(id) } });
    await sync.round();
    const st = sync.noteOf(join('Board', 'Board.md'))!;
    // The server holds the note as it exports it, with no line break at the end.
    server.her(st.docId, (text) => text.trimEnd());
    await sync.syncNote(st);
    expect(st.agreedServer).toBe(BOARD);
    const end = readFileSync(path, 'utf8').endsWith('\n') ? '\n' : '';
    served = SERVED;
    server.docs.get(st.docId)!.commentsAt = 99;
    await sync.syncNote(st);
    await sync.syncNote(st);
    const file = readFileSync(path, 'utf8');
    expect(file).toBe('# Board\n\n' + SERVED.text + end);
    expect(JSON.parse(readFileSync(join(root, 'Board', 'comments.json'), 'utf8'))).toEqual(SERVED.comments);
    expect(st.stopped).toBeUndefined();
    server.docs.get(st.docId)!.commentsAt = 100;
    await sync.syncNote(st);
    expect(readFileSync(path, 'utf8'), 'read again, nothing changes').toBe(file);
  });
});
