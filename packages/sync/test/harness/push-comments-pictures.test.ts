// A photo board's comments in comments.json (comments.md §13, §15): each comment on a picture says which picture as the
// note writes it, which copy when the note holds it more than once, and which part. The fields are for a reader such as
// an agent; Moss ignores them, and a file that comes back without them, or with older ones, changes nothing.
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { $getRoot, type ElementNode, type LexicalNode } from 'lexical';
import { toBase64 } from '@moss-multi/core/tree-anchor';
import { pictureKey } from '@moss-multi/protocol/picture-area';
import { changedComments } from '../../src/doc/comment-merge.ts';
import { sidecarOf } from '../../src/doc/comments.ts';
import { serverWrite } from '../../src/server-doc.ts';
import { openDoc, start } from './do-harness.ts';

const OWNER = { reviewer: { id: 'ada', role: 'owner' as const } };
const AREA = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };
const BOARD = 'Board.\n\n| Room | Look |\n| --- | --- |\n| Hall | ![The tiles](assets/tiles.png) |\n| Bath | ![The site](assets/site.png) |\n'
  + '| Den | ![The tiles](assets/tiles.png) |\n| Loft | empty |\n\nEnd.';

/** The note's picture items in reading order. */
function pictures(doc: Y.Doc): Y.Item[] {
  const out: Y.Item[] = [];
  const visit = (type: Y.AbstractType<unknown>): void => {
    for (let item = type._start; item; item = item.right) {
      if (item.deleted || !(item.content instanceof Y.ContentType)) continue;
      const inner = item.content.type;
      if (inner instanceof Y.XmlElement && inner.getAttribute('__type') === 'image') out.push(item);
      visit(inner as Y.AbstractType<unknown>);
    }
  };
  visit(doc.get('root', Y.XmlText) as unknown as Y.AbstractType<unknown>);
  return out;
}

/** A tab's block anchor on the picture item, as it mints one. */
function on(item: Y.Item) {
  const at = toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ type: null, tname: null, item: { client: item.id.client, clock: item.id.clock }, assoc: 0 })));
  return { kind: 'block' as const, start: at, end: at };
}

/** A board with comments made in the app: on part of the one photo, and on each copy of the photo it holds twice. */
async function board() {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'f', ownerId: 'ada', markdown: BOARD } as never);
  const [first, site, second] = pictures(opened.dobj.document);
  expect(await opened.dobj.createComment({ author: 'ada', id: 's1', text: 'Too dark here', anchor: on(site!), area: AREA })).toMatchObject({ ok: true });
  expect(await opened.dobj.createComment({ author: 'ada', id: 't1', text: 'These tiles', anchor: on(first!) })).toMatchObject({ ok: true });
  expect(await opened.dobj.createComment({ author: 'ada', id: 't2', text: 'Not these', anchor: on(second!) })).toMatchObject({ ok: true });
  expect(await opened.dobj.createComment({ author: 'ben', id: 'r1', text: 'Agreed', parentId: 't1' })).toMatchObject({ ok: true });
  const files = await opened.dobj.mossFiles(OWNER);
  if (!files.ok) throw new Error('no files');
  const push = (text: string, comments: Record<string, unknown>) => opened.dobj.push({
    newText: text, baseHash: files.contentHash, baseText: files.base, force: false, suggest: false,
    comments, baseComments: files.comments, keepsSource: true,
    reviewer: { id: 'sync', role: 'editor' }, authorName: 'Sync', actor: { kind: 'agent', principalId: 'sync', sessionId: null, shareToken: null },
  });
  return { opened, files, push };
}

const READER = ['picture', 'area', 'pictureLabel'];
const without = (comments: Record<string, Record<string, unknown>>, fields = READER) =>
  Object.fromEntries(Object.entries(comments).map(([id, entry]) => [id, Object.fromEntries(Object.entries(entry).filter(([key]) => !fields.includes(key)))]));

describe('comments.json says which picture @p:mean-1 @p:agt-1', () => {
  it('names the picture, which copy of one held twice, and the part, on each root on a picture', async () => {
    const { files } = await board();
    const { s1, t1, t2, r1 } = files.comments as Record<string, Record<string, unknown>>;
    expect(s1).toMatchObject({ picture: { src: 'assets/site.png', alt: 'The site' }, area: { ...AREA, picture: pictureKey('assets/site.png') }, pictureLabel: 'The site' });
    expect(t1).toMatchObject({ picture: { src: 'assets/tiles.png', alt: 'The tiles', copy: 1, copies: 2 }, pictureLabel: 'The tiles' });
    expect(t2).toMatchObject({ picture: { src: 'assets/tiles.png', alt: 'The tiles', copy: 2, copies: 2 }, pictureLabel: 'The tiles' });
    expect(t1).not.toHaveProperty('area');
    expect(s1!.picture).not.toHaveProperty('copy');
    expect(r1, 'a reply says nothing of the picture').toEqual({ text: 'Agreed', createdAt: r1!.createdAt, updatedAt: r1!.updatedAt, source: 'user', parentId: 't1' });
  });

  it('sent back as they came, the files change nothing and come back byte for byte', async () => {
    const { opened, files, push } = await board();
    const records = JSON.stringify(sidecarOf(opened.dobj.document));
    const listed = JSON.stringify(await opened.dobj.listComments(OWNER));
    const verdict = await push(files.text, files.comments);
    if (!verdict.ok || !verdict.moss) throw new Error('refused');
    expect(JSON.stringify(verdict.moss.comments)).toBe(JSON.stringify(files.comments));
    expect(verdict.moss.text).toBe(files.text);
    expect(JSON.stringify(sidecarOf(opened.dobj.document))).toBe(records);
    expect(JSON.stringify(await opened.dobj.listComments(OWNER))).toBe(listed);
  });

  it('a file without them, as Moss rewrites it, or with older ones, changes nothing and gets them back', async () => {
    const stale = (comments: Record<string, Record<string, unknown>>) => ({
      ...comments,
      s1: { ...comments.s1, picture: { src: 'assets/old.png' }, area: { x: 0, y: 0, w: 1, h: 1, picture: pictureKey('assets/old.png') }, pictureLabel: 'Old' },
      t1: { ...comments.t1, picture: { ...(comments.t1!.picture as object), copy: 2 } },
    });
    for (const [why, change] of [['moss rewrote it', (c: Record<string, Record<string, unknown>>) => without(c)], ['older fields', stale]] as const) {
      const { opened, files, push } = await board();
      const comments = change(files.comments as Record<string, Record<string, unknown>>);
      expect(changedComments(comments, files.comments), `${why}: no comment changed`).toBe(0);
      const listed = JSON.stringify(await opened.dobj.listComments(OWNER));
      const verdict = await push(files.text, comments);
      if (!verdict.ok || !verdict.moss) throw new Error('refused');
      expect(JSON.stringify(await opened.dobj.listComments(OWNER)), why).toBe(listed);
      expect(verdict.moss.comments, why).toEqual(files.comments);
      expect(verdict.moss.text, why).toBe(files.text);
    }
  });

  it('a photo moved to another cell in the app keeps its name and part in comments.json', async () => {
    const { opened } = await board();
    serverWrite(opened.dobj.document, 'app', () => {
      const all = (node: LexicalNode): LexicalNode[] => [node, ...('getChildren' in node ? (node as ElementNode).getChildren().flatMap(all) : [])];
      const nodes = all($getRoot());
      const site = nodes.filter((node) => node.getType() === 'image')[1]!;
      const cells = nodes.filter((node) => node.getType() === 'tablecell');
      const loft = (cells[cells.length - 1] as ElementNode).getFirstChild() as ElementNode;
      loft.clear();
      loft.append(site);
    });
    const files = await opened.dobj.mossFiles(OWNER);
    if (!files.ok) throw new Error('no files');
    expect(files.base).toContain('| Loft | ![The site](assets/site.png) |');
    const s1 = (files.comments as Record<string, Record<string, unknown>>).s1!;
    // Moved, the photo is a new one to the server until the comment is placed on it again: no claim of which one, and
    // its name and part still say which photo and where.
    expect(s1).not.toHaveProperty('picture');
    expect(s1).toMatchObject({ area: { ...AREA, picture: pictureKey('assets/site.png') }, pictureLabel: 'The site' });
    // The copies left are counted without it.
    expect((files.comments as Record<string, Record<string, unknown>>).t2!.picture).toMatchObject({ copy: 2, copies: 2 });
  });
});
