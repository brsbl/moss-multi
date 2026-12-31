// A push that moves table rows (A§17): a board's row, with its photo, its typed cells and every comment in it, lands
// where the file has it when nothing changed since the push's base, or what changed is elsewhere. The note as it was
// is kept first. Its comments follow it as comments follow a moved block: the row reads the same, once before and
// once after, or its cell does, or its photo. A move lands whole or not at all: a row she changed or moved since the
// base is not moved, as which row is meant no merge can say.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { $createParagraphNode, $createTextNode, $getRoot, type ElementNode, type LexicalNode } from 'lexical';
import { $createTableCellNode, $createTableRowNode, $isTableCellNode, $isTableRowNode } from '@lexical/table';
import { sha256Hex } from '../../src/doc/bases.ts';
import { bodyState } from '../../src/reconcile.ts';
import { serverWrite } from '../../src/server-doc.ts';
import { captureRestoreBase } from '../../src/restore-base.ts';
import { openDoc, start, wake } from './do-harness.ts';
import { LiveClient, syncAll } from './live-client.ts';
import { typeAfter } from './keep-harness.ts';

const OWNER = { reviewer: { id: 'ada', role: 'owner' as const } };
const HALL = '| Hall | ![The tiles](assets/tiles.png) | warm grey |';
const BATH = '| Bath | ![The site](assets/site.png) | too dark |';
const DEN = '| Den | plain | cosy |';
const LOFT = '| Loft | empty | later |';
const HEAD = '| Room | Look | Note |\n| --- | --- | --- |';
const board = (rows: string[], other = ['| Lamp | shop | soon |']) => `Plan.\n\n${HEAD}\n${rows.join('\n')}\n\nElsewhere:\n\n${HEAD}\n${other.join('\n')}`;
const AREA = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };

/** A board with comments made in the app: on words and on a photo in one row, on part of the other photo, on words in a third. */
async function note(rows = [HALL, BATH, DEN, LOFT], other?: string[]) {
  const opened = await start(openDoc());
  const created = await opened.dobj.create({ folderId: 'f', ownerId: 'ada', author: 'ada', markdown: board(rows, other) });
  expect(await opened.dobj.createComment({ author: 'ada', id: 'w1', text: 'On words', anchor: { quote: 'warm grey' } })).toMatchObject({ ok: true });
  expect(await opened.dobj.createComment({ author: 'ada', id: 'p1', text: 'On the photo', anchor: { kind: 'block', picture: 'assets/tiles.png' } })).toMatchObject({ ok: true });
  expect(await opened.dobj.createComment({ author: 'ada', id: 'a1', text: 'On a part', anchor: { kind: 'block', picture: 'assets/site.png' }, area: AREA })).toMatchObject({ ok: true });
  const push = async (next: string, base = created, who = 'agent-1') => opened.dobj.push({
    newText: next, baseHash: await sha256Hex(base), baseText: base, force: false, suggest: false,
    reviewer: { id: who, role: who === 'ada' ? 'owner' : 'editor' }, authorName: who,
  } as never);
  const comments = async () => {
    const listed = await opened.dobj.listComments(OWNER);
    return Object.fromEntries(('comments' in listed ? listed.comments : []).map((c) => [c.id, {
      status: c.status, quote: c.quote, picture: c.picture?.src ?? null, area: c.area ?? null,
    }]));
  };
  const versionOf = async (markdown: string) => {
    const listed = await opened.dobj.listVersions(OWNER);
    for (const version of 'versions' in listed ? listed.versions : []) {
      const one = await opened.dobj.getVersion({ id: version.id, ...OWNER });
      if ('version' in one && one.version.markdown === markdown) return version.id;
    }
    return '';
  };
  const kept = async (markdown: string) => (await versionOf(markdown)) !== '';
  const comment = async (id: string, quote: string) => expect(await opened.dobj.createComment({ author: 'ada', id, text: 'On it', anchor: { quote } })).toMatchObject({ ok: true });
  return { opened, created, push, comments, kept, versionOf, comment, now: () => opened.dobj.exportMarkdown() };
}

const REFUSED = 'a table row this push moves was changed or moved since its base';
const on = (quote: string) => ({ status: 'anchored', quote, picture: null, area: null });
const ALL_ON = {
  w1: { status: 'anchored', quote: 'warm grey', picture: null, area: null },
  p1: { status: 'anchored', quote: '\ufffc', picture: 'assets/tiles.png', area: null },
  a1: { status: 'anchored', quote: '\ufffc', picture: 'assets/site.png', area: AREA },
};

describe('a push moves table rows @p:agt-1', () => {
  it('a row with a photo and comments moved down and up lands there with all of them; the note is kept first', async () => {
    for (const rows of [[BATH, DEN, HALL, LOFT], [DEN, HALL, BATH, LOFT], [HALL, BATH, LOFT, DEN]]) {
      const doc = await note();
      const next = board(rows);
      expect(await doc.push(next)).toMatchObject({ ok: true, failedHunks: [] });
      expect(await doc.now()).toBe(next);
      expect(await doc.comments()).toEqual(ALL_ON);
      expect(await doc.kept(doc.created)).toBe(true);
    }
  });

  it('two rows swapped, and a row moved to another table, keep their comments', async () => {
    for (const next of [board([BATH, HALL, DEN, LOFT]), board([BATH, DEN, LOFT], ['| Lamp | shop | soon |', HALL])]) {
      const doc = await note();
      expect(await doc.push(next)).toMatchObject({ ok: true, failedHunks: [] });
      expect(await doc.now()).toBe(next);
      expect(await doc.comments()).toEqual(ALL_ON);
      expect(await doc.kept(doc.created)).toBe(true);
    }
  });

  it('a row moved past its identical twin lands; the comments in other rows stay', async () => {
    const doc = await note([HALL, DEN, BATH, DEN, LOFT]);
    const next = board([DEN, HALL, BATH, LOFT, DEN]);
    expect(await doc.push(next)).toMatchObject({ ok: true, failedHunks: [] });
    expect(await doc.now()).toBe(next);
    expect(await doc.comments()).toEqual(ALL_ON);
  });

  it('words typed offline in a row the push moved meanwhile come back where the row was, and the move lands (T9.57)', async () => {
    const doc = await note();
    const ben = await LiveClient.open(doc.opened, { id: 'ben', name: 'Ben', role: 'editor' });
    await syncAll(ben);
    typeAfter(ben.editor, 'cosy', ' BEN OFFLINE');
    const moved = board([HALL, BATH, LOFT, DEN]);
    expect(await doc.push(moved)).toMatchObject({ ok: true, failedHunks: [] });
    await syncAll(ben);
    await syncAll(ben);
    const after = await doc.now();
    // The move lands; the old row, which he typed into unseen, stays where it was holding his words.
    expect(after).toContain('| Bath | ![The site](assets/site.png) | too dark |\n| BEN OFFLINE |\n| Loft | empty | later |\n| Den | plain | cosy |');
    ben.dispose();
  });

  it('a row she typed in since the base is not moved, and her words stay; typing elsewhere lets the move land', async () => {
    const typed = await note();
    const hers = board([HALL.replace('warm grey', 'warm grey, she said'), BATH, DEN, LOFT]);
    expect(await typed.push(hers, typed.created, 'ada')).toMatchObject({ ok: true });
    expect(await typed.push(board([BATH, DEN, HALL, LOFT]))).toMatchObject({ ok: false, reason: 'push-unverified', message: REFUSED });
    expect(await typed.now()).toBe(hers);

    const elsewhere = await note();
    expect(await elsewhere.push(board([HALL, BATH, DEN, LOFT.replace('later', 'later on')]), elsewhere.created, 'ada')).toMatchObject({ ok: true });
    expect(await elsewhere.push(board([BATH, DEN, HALL, LOFT]))).toMatchObject({ ok: true, failedHunks: [] });
    expect(await elsewhere.now()).toBe(board([BATH, DEN, HALL, LOFT.replace('later', 'later on')]));
    expect(await elsewhere.comments()).toEqual(ALL_ON);
  });

  it('a row made anew where it moved, here into another table, keeps the height and cell colour only the note holds', async () => {
    const doc = await note();
    const all = (node: LexicalNode): LexicalNode[] => [node, ...('getChildren' in node ? (node as ElementNode).getChildren().flatMap(all) : [])];
    serverWrite(doc.opened.dobj.document, 'app', () => {
      const bath = all($getRoot()).find((node) => $isTableRowNode(node) && node.getTextContent().includes('Bath'));
      if (!$isTableRowNode(bath)) throw new Error('no row');
      bath.setHeight(80);
      const cell = bath.getFirstChild();
      if ($isTableCellNode(cell)) cell.setBackgroundColor('#ffeeaa');
    });
    expect(await doc.now(), 'the file holds neither').toBe(doc.created);
    const next = board([HALL, DEN, LOFT], ['| Lamp | shop | soon |', BATH]);
    expect(await doc.push(next)).toMatchObject({ ok: true, failedHunks: [] });
    expect(await doc.now()).toBe(next);
    const rows: Record<string, unknown>[] = [];
    const visit = (json: Record<string, unknown>) => {
      if (json.type === 'tablerow') rows.push(json);
      for (const child of (json.children as Record<string, unknown>[] | undefined) ?? []) visit(child);
    };
    visit(bodyState(doc.opened.dobj.document).root as unknown as Record<string, unknown>);
    const bath = rows.find((row) => JSON.stringify(row).includes('Bath'))!;
    expect(bath.height).toBe(80);
    expect((bath.children as Record<string, unknown>[])[0]!.backgroundColor).toBe('#ffeeaa');
    expect(await doc.comments()).toEqual(ALL_ON);
  });
});


describe('a move lands whole, or not at all @p:agt-1', () => {
  const PORCH = '| Porch | open | bright |';
  const ATTIC = '| Attic | dusty | cold |';

  it('a move whose other half cannot land beside her new row is refused; the whole table stays as she left it', async () => {
    const doc = await note([HALL, BATH, DEN, LOFT, PORCH]);
    const hers = board([HALL, BATH, DEN, LOFT, ATTIC, PORCH]);
    expect(await doc.push(hers, doc.created, 'ada')).toMatchObject({ ok: true });
    expect(await doc.push(board([HALL, DEN, LOFT, BATH, PORCH]))).toMatchObject({ ok: false, reason: 'push-unverified', message: REFUSED });
    expect(await doc.now()).toBe(hers);
    expect(await doc.comments()).toEqual(ALL_ON);
  });

  it('two people move one row from the same base: the second is refused, and the row stays once, where the first put it', async () => {
    const doc = await note();
    const hers = board([HALL, DEN, BATH, LOFT]);
    expect(await doc.push(hers, doc.created, 'ada')).toMatchObject({ ok: true });
    expect(await doc.push(board([HALL, DEN, LOFT, BATH]))).toMatchObject({ ok: false, reason: 'push-unverified', message: REFUSED });
    expect(await doc.now()).toBe(hers);
    expect(await doc.comments()).toEqual(ALL_ON);
  });

  // A row moved and edited is another line in the push: its photo says which row it is.
  const MOVED_HALL = HALL.replace('| Hall |', '| Hall, moved |');

  it('a photo row moved and edited after she changed it is refused, so the row is never left in both places', async () => {
    for (const next of [board([BATH, DEN, MOVED_HALL, LOFT]), board([BATH, DEN, MOVED_HALL, LOFT], ['| Lamp | shop | soon |', '| Porch | open | bright |'])]) {
      const doc = await note(undefined, ['| Porch | open | bright |', '| Lamp | shop | soon |']);
      const hers = board([HALL.replace('![The tiles]', '![The new tiles]'), BATH, DEN, LOFT], ['| Porch | open | bright |', '| Lamp | shop | soon |']);
      expect(await doc.push(hers, doc.created, 'ada')).toMatchObject({ ok: true });
      expect(await doc.push(next)).toMatchObject({ ok: false, reason: 'push-unverified', message: REFUSED });
      expect(await doc.now()).toBe(hers);
      expect(await doc.comments()).toEqual(ALL_ON);
    }
  });

  it('a photo row moved and edited to where she added a row is refused, so the row is never lost', async () => {
    const doc = await note();
    const hers = board([HALL, BATH, DEN, '| Attic | dusty | cold |', LOFT]);
    expect(await doc.push(hers, doc.created, 'ada')).toMatchObject({ ok: true });
    expect(await doc.push(board([BATH, DEN, MOVED_HALL, LOFT]))).toMatchObject({ ok: false, reason: 'push-unverified', message: REFUSED });
    expect(await doc.now()).toBe(hers);
    expect(await doc.comments()).toEqual(ALL_ON);
  });

  it('a photo row moved and edited lands when she changed another row, or commented on part of its photo', async () => {
    const elsewhere = await note();
    expect(await elsewhere.push(board([HALL, BATH, DEN, LOFT.replace('later', 'later on')]), elsewhere.created, 'ada')).toMatchObject({ ok: true });
    expect(await elsewhere.push(board([BATH, DEN, MOVED_HALL, LOFT]))).toMatchObject({ ok: true, failedHunks: [] });
    expect(await elsewhere.now()).toBe(board([BATH, DEN, MOVED_HALL, LOFT.replace('later', 'later on')]));
    expect(await elsewhere.comments()).toEqual(ALL_ON);

    const area = await note();
    expect(await area.opened.dobj.createComment({ author: 'ada', id: 'a2', text: 'This part', anchor: { kind: 'block', picture: 'assets/tiles.png' }, area: AREA })).toMatchObject({ ok: true });
    expect(await area.push(board([BATH, DEN, MOVED_HALL, LOFT]))).toMatchObject({ ok: true, failedHunks: [] });
    expect(await area.now()).toBe(board([BATH, DEN, MOVED_HALL, LOFT]));
    expect(await area.comments()).toEqual({ ...ALL_ON, a2: { status: 'anchored', quote: '\ufffc', picture: 'assets/tiles.png', area: AREA } });
  });

  it('a photo row moved and edited into another table keeps the comment on its unchanged cell and its photo, and the note is kept first', async () => {
    const doc = await note();
    await doc.comment('b1', 'Bath');
    const next = board([HALL, DEN, LOFT], ['| Lamp | shop | soon |', BATH.replace('too dark', 'too dark still')]);
    expect(await doc.push(next)).toMatchObject({ ok: true, failedHunks: [] });
    expect(await doc.now()).toBe(next);
    expect(await doc.comments()).toEqual({ ...ALL_ON, b1: on('Bath') });
    expect(await doc.kept(doc.created)).toBe(true);
  });

  it('a commented photo copied into another row while rows move: its comment detaches, with its part, as for any copy', async () => {
    const copy = '| Porch | ![Other site](assets/site.png) | open |';
    for (const rows of [[HALL, BATH, DEN, LOFT, copy], [DEN, HALL, BATH, LOFT, copy]]) {
      const doc = await note();
      const next = board(rows);
      expect(await doc.push(next)).toMatchObject({ ok: true });
      expect(await doc.now()).toBe(next);
      const now = await doc.comments();
      expect(now.a1, rows[0]).toMatchObject({ status: 'orphaned', area: AREA });
      expect(now.p1).toEqual(ALL_ON.p1);
    }
  });

  it('a word comment never jumps to another row whose cell now reads its words', async () => {
    const doc = await note([HALL.replace('warm grey', 'Approved'), BATH.replace('too dark', 'Pending'), DEN, LOFT]);
    await doc.comment('s1', 'Approved');
    const next = board([BATH.replace('too dark', 'Approved'), HALL.replace('warm grey', 'Review'), DEN, LOFT]);
    expect(await doc.push(next)).toMatchObject({ ok: true });
    const s1 = (await doc.comments()).s1 as { status: string; quote: string };
    const listed = await doc.opened.dobj.listComments(OWNER);
    const where = 'comments' in listed ? listed.comments.find((c) => c.id === 's1') : undefined;
    expect(s1.status === 'orphaned' || !JSON.stringify(where).includes('Bath'), JSON.stringify(where)).toBe(true);
  });

  it('a row moved and edited in one push keeps the comments on its unchanged cells and on its photos, the marked part too', async () => {
    const doc = await note();
    await doc.comment('b1', 'Bath');
    const hall = HALL.replace('![The tiles](assets/tiles.png)', '![The tiles](assets/tiles.png)\\n\\nNew tiles');
    const next = board([DEN, hall, LOFT, BATH.replace('too dark', 'too dark still')]);
    expect(await doc.push(next)).toMatchObject({ ok: true, failedHunks: [] });
    expect(await doc.now()).toBe(next);
    expect(await doc.comments()).toEqual({ ...ALL_ON, b1: on('Bath') });
  });

  it('two rows swapped between tables, sharing a cell, each go with their own comments', async () => {
    const den = '| Den | plain | cosy |';
    const lamp = '| Lamp | plain | cosy |';
    const doc = await note([HALL, BATH, den, LOFT], [lamp]);
    await doc.comment('d1', 'Den');
    await doc.comment('l1', 'Lamp');
    const next = board([HALL, BATH, lamp, LOFT], [den]);
    expect(await doc.push(next)).toMatchObject({ ok: true, failedHunks: [] });
    expect(await doc.now()).toBe(next);
    expect(await doc.comments()).toEqual({ ...ALL_ON, d1: on('Den'), l1: on('Lamp') });
  });

  it('the version kept before a row move restores the rows where they were', async () => {
    const doc = await note();
    const ada = await LiveClient.open(doc.opened, { id: 'ada', role: 'editor' });
    try {
      expect(await doc.push(board([BATH, DEN, HALL, LOFT]))).toMatchObject({ ok: true, failedHunks: [] });
      await syncAll(ada);
      await syncAll(ada);
      const id = await doc.versionOf(doc.created);
      expect(id, 'the note before the move is a version').not.toBe('');
      const restored = await doc.opened.dobj.restoreVersion({ id, reviewer: { id: 'ada', role: 'editor' }, base: { ...captureRestoreBase(ada.doc, ada.payloads), age: 0 } });
      expect(restored).toMatchObject({ ok: true });
      expect(await doc.now()).toBe(doc.created);
    } finally {
      ada.dispose();
    }
  });
});

describe('a push waits for a row someone is changing @p:agt-1 @p:col-1', () => {
  afterEach(() => vi.useRealTimers());
  const all = (node: LexicalNode): LexicalNode[] => [node, ...('getChildren' in node ? (node as ElementNode).getChildren().flatMap(all) : [])];
  const typeIn = (ada: LiveClient, from: string, to: string) => ada.editor.update(() => {
    const text = all($getRoot()).find((node) => node.getTextContent() === from && node.getType() === 'text');
    if (!text) throw new Error('no text ' + from);
    (text as unknown as { setTextContent(value: string): void }).setTextContent(to);
  }, { discrete: true });

  it('the half minute holds across a wake of the note: still try again soon at twenty seconds, landing at thirty', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const doc = await note();
    const ada = await LiveClient.open(doc.opened, { id: 'ada', name: 'Ada' });
    await ada.sync();
    typeIn(ada, 'warm grey', 'warm grey, she says');
    await ada.up();
    const now = await doc.now();
    const moved = board([BATH, DEN, HALL.replace('warm grey', 'warm grey, she says'), LOFT]);
    const woken = await start(wake(doc.opened));
    const push = async () => woken.dobj.push({ newText: moved, baseHash: await sha256Hex(now), baseText: now, force: false, suggest: false, reviewer: { id: 'agent-1', role: 'editor' }, authorName: 'agent-1' } as never);
    vi.setSystemTime(Date.now() + 20_000);
    expect(await push()).toMatchObject({ ok: false, status: 429, reason: 'row-in-use' });
    vi.setSystemTime(Date.now() + 10_001);
    expect(await push()).toMatchObject({ ok: true, failedHunks: [] });
  });

  it('a whole row she just pasted in one go holds a push that takes it out, not one that moves a row beside it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const doc = await note();
    const ada = await LiveClient.open(doc.opened, { id: 'ada', name: 'Ada' });
    await ada.sync();
    ada.editor.update(() => {
      const hall = all($getRoot()).find((node) => $isTableRowNode(node) && node.getTextContent().startsWith('Hall'))!;
      const row = $createTableRowNode();
      for (const word of ['Attic', 'dusty', 'cold']) row.append($createTableCellNode().append($createParagraphNode().append($createTextNode(word))));
      hall.insertAfter(row);
    }, { discrete: true });
    await ada.up();
    const now = await doc.now();
    expect(now).toBe(board([HALL, '| Attic | dusty | cold |', BATH, DEN, LOFT]));
    const push = async (next: string) => doc.opened.dobj.push({ newText: next, baseHash: await sha256Hex(now), baseText: now, force: false, suggest: false, reviewer: { id: 'agent-1', role: 'editor' }, authorName: 'agent-1' } as never);
    expect(await push(board([HALL, BATH, DEN, LOFT, '| Attic | dusty | cold |']))).toMatchObject({ ok: false, status: 429, reason: 'row-in-use' });
    expect(await push(board([HALL, '| Attic | dusty | cold |', DEN, BATH, LOFT]))).toMatchObject({ ok: true });
  });

  it('rows swapped between two tables wait while she changed one of them', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const doc = await note();
    const ada = await LiveClient.open(doc.opened, { id: 'ada', name: 'Ada' });
    await ada.sync();
    typeIn(ada, 'cosy', 'cosy, she says');
    await ada.up();
    const now = await doc.now();
    const den = '| Den | plain | cosy, she says |';
    const next = board([HALL, BATH, '| Lamp | shop | soon |', LOFT], [den]);
    const push = async () => doc.opened.dobj.push({ newText: next, baseHash: await sha256Hex(now), baseText: now, force: false, suggest: false, reviewer: { id: 'agent-1', role: 'editor' }, authorName: 'agent-1' } as never);
    expect(await push()).toMatchObject({ ok: false, status: 429, reason: 'row-in-use' });
    expect(await doc.now()).toBe(now);
    vi.setSystemTime(Date.now() + 30_001);
    expect(await push()).toMatchObject({ ok: true });
    expect(await doc.now()).toBe(next);
  });


  it('her change in the row in the last thirty seconds: try again soon, nothing lands; after that, it lands with her words', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const doc = await note();
    const ada = await LiveClient.open(doc.opened, { id: 'ada', name: 'Ada' });
    await ada.sync();
    ada.editor.update(() => {
      const all = (node: LexicalNode): LexicalNode[] => [node, ...('getChildren' in node ? (node as ElementNode).getChildren().flatMap(all) : [])];
      const text = all($getRoot()).find((node) => node.getTextContent() === 'warm grey' && node.getType() === 'text');
      if (!text) throw new Error('no text');
      (text as unknown as { setTextContent(value: string): void }).setTextContent('warm grey, she says');
    }, { discrete: true });
    await ada.up();
    const now = await doc.now();
    expect(now).toBe(board([HALL.replace('warm grey', 'warm grey, she says'), BATH, DEN, LOFT]));
    const moved = board([BATH, DEN, HALL.replace('warm grey', 'warm grey, she says'), LOFT]);
    expect(await doc.push(moved, now)).toMatchObject({ ok: false, status: 429, reason: 'row-in-use', retryAfterSec: 30 });
    expect(await doc.now()).toBe(now);
    expect(await doc.versionOf(now), 'nothing kept for a push that waits').toBe('');
    vi.setSystemTime(Date.now() + 20_000);
    expect(await doc.push(moved, now)).toMatchObject({ ok: false, status: 429, reason: 'row-in-use' });
    vi.setSystemTime(Date.now() + 10_001);
    expect(await doc.push(moved, now)).toMatchObject({ ok: true, failedHunks: [] });
    expect(await doc.now()).toBe(moved);
  });

});
