// A push that moves table rows (A§17): a board's row, with its photo, its typed cells and every comment in it, lands
// where the file has it when nothing changed since the push's base, or what changed is elsewhere. The note as it was
// is kept first. Its comments follow it as comments follow a moved block: the row reads the same, once before and
// once after. A row she changed since the base is not moved: which row is meant, no merge can say.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import { $getRoot, type ElementNode, type LexicalNode } from 'lexical';
import { $isTableCellNode, $isTableRowNode } from '@lexical/table';
import { sha256Hex } from '../../src/doc/bases.ts';
import { bodyState } from '../../src/reconcile.ts';
import { serverWrite } from '../../src/server-doc.ts';
import { connect, openDoc, start } from './do-harness.ts';
import { LiveClient } from './live-client.ts';

const OWNER = { reviewer: { id: 'ada', role: 'owner' as const } };
const HALL = '| Hall | ![The tiles](assets/tiles.png) | warm grey |';
const BATH = '| Bath | ![The site](assets/site.png) | too dark |';
const DEN = '| Den | plain | cosy |';
const LOFT = '| Loft | empty | later |';
const HEAD = '| Room | Look | Note |\n| --- | --- | --- |';
const board = (rows: string[], other = ['| Lamp | shop | soon |']) => `Plan.\n\n${HEAD}\n${rows.join('\n')}\n\nElsewhere:\n\n${HEAD}\n${other.join('\n')}`;
const AREA = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };

/** A board with comments made in the app: on words and on a photo in one row, on part of the other photo, on words in a third. */
async function note(rows = [HALL, BATH, DEN, LOFT]) {
  const opened = await start(openDoc());
  const created = await opened.dobj.create({ folderId: 'f', ownerId: 'ada', author: 'ada', markdown: board(rows) });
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
  const kept = async (markdown: string) => {
    const listed = await opened.dobj.listVersions(OWNER);
    for (const version of 'versions' in listed ? listed.versions : []) {
      const one = await opened.dobj.getVersion({ id: version.id, ...OWNER });
      if ('version' in one && one.version.markdown === markdown) return true;
    }
    return false;
  };
  return { opened, created, push, comments, kept, now: () => opened.dobj.exportMarkdown() };
}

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

  it('a row she typed in since the base is not moved, and her words stay; typing elsewhere lets the move land', async () => {
    const typed = await note();
    const hers = board([HALL.replace('warm grey', 'warm grey, she said'), BATH, DEN, LOFT]);
    expect(await typed.push(hers, typed.created, 'ada')).toMatchObject({ ok: true });
    expect(await typed.push(board([BATH, DEN, HALL, LOFT]))).toMatchObject({ ok: false, reason: 'push-unverified', message: 'a table row this push moves was changed since its base' });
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

/** A presence frame, as a pane sends its cursor. */
function presence(id: number, position: unknown, clock = 1) {
  const value = { name: 'Ada', color: '#abcdef', user: { principalId: 'ada', name: 'Ada', isAgent: false, color: '#abcdef', colorSettled: true }, focusing: true, anchorPos: position, focusPos: position };
  const body = encoding.createEncoder();
  encoding.writeVarUint(body, 1); encoding.writeVarUint(body, id); encoding.writeVarUint(body, clock);
  encoding.writeVarString(body, JSON.stringify(value));
  const out = encoding.createEncoder(); encoding.writeVarUint(out, 1);
  encoding.writeVarUint8Array(out, encoding.toUint8Array(body));
  return encoding.toUint8Array(out);
}

/** A cursor at the start of the paragraph that holds words, as a relative position. */
function cursorAt(doc: Y.Doc, words: string): unknown {
  let found: Y.XmlText | null = null;
  const visit = (type: Y.XmlText) => {
    if (type.getAttribute('__type') === 'paragraph' && type.toString().includes(words)) found = type;
    for (let item = type._start; item; item = item.right) if (!item.deleted && item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlText) visit(item.content.type);
  };
  visit(doc.get('root', Y.XmlText));
  if (!found) throw new Error(`no paragraph holds ${words}`);
  return Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(found, 0));
}

describe('a push waits for a row someone is in @p:agt-1 @p:col-1', () => {
  afterEach(() => vi.useRealTimers());
  const MOVED = board([BATH, DEN, HALL, LOFT]);

  it('her cursor in the row it moves: try again soon, nothing lands; her cursor elsewhere on the board: it lands', async () => {
    const doc = await note();
    const ada = await connect(doc.opened, { id: 'ada', name: 'Ada' });
    await ada.deliver(presence(42, cursorAt(doc.opened.dobj.document, 'warm grey')));
    expect(await doc.push(MOVED)).toMatchObject({ ok: false, status: 429, reason: 'row-in-use', retryAfterSec: 10 });
    expect(await doc.now()).toBe(doc.created);
    expect(await doc.kept(doc.created), 'nothing kept for a push that waits').toBe(false);
    await ada.deliver(presence(42, cursorAt(doc.opened.dobj.document, 'soon'), 2));
    expect(await doc.push(MOVED)).toMatchObject({ ok: true, failedHunks: [] });
    expect(await doc.now()).toBe(MOVED);
    expect(await doc.comments()).toEqual(ALL_ON);
  });

  it('her change in the row in the last ten seconds: try again soon; after that, it lands with her words', async () => {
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
    expect(await doc.push(moved, now)).toMatchObject({ ok: false, status: 429, reason: 'row-in-use' });
    vi.setSystemTime(Date.now() + 10_001);
    expect(await doc.push(moved, now)).toMatchObject({ ok: true, failedHunks: [] });
    expect(await doc.now()).toBe(moved);
  });
});
