// Which picture a comment stays on through an agent's edit, and what a peer types meanwhile (docs/design/comments.md
// §15): a comment stays on its own file's picture or detaches, never lands on another picture, and an edit around a
// picture never recreates a block a person is typing in.
// @p:mean-1 @p:agt-1
import { $getRoot, $isElementNode, $isTextNode, type LexicalNode, type TextNode } from 'lexical';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { toBase64 } from '@moss-multi/core/tree-anchor';
import { COMMENTS_CLIENT_META, DocComments, listComments } from './doc/comments.ts';
import type { DocStore } from './doc/persistence.ts';
import { payloadDocsFor } from './payload-docs.ts';
import { bodyState, reconcileBody } from './reconcile.ts';
import { exportDocMarkdown, importBody, serverWrite } from './server-doc.ts';

function storeFor(): DocStore {
  const meta = new Map([[COMMENTS_CLIENT_META, '']]);
  return { meta: (key: string) => meta.get(key) ?? null, setMeta: (key: string, value: string) => void meta.set(key, value) } as unknown as DocStore;
}

function docOf(markdown: string): Y.Doc {
  const doc = new Y.Doc();
  importBody(doc, markdown);
  return doc;
}

function share(from: Y.Doc, to: Y.Doc): void {
  Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), 'remote');
  const target = payloadDocsFor(to);
  for (const [id, doc] of payloadDocsFor(from).docs) {
    const held = target.hold(id);
    Y.applyUpdate(held, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(held)), 'remote');
  }
}

function fork(live: Y.Doc): Y.Doc {
  const peer = new Y.Doc();
  share(live, peer);
  return peer;
}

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

const srcOf = (item: Y.Item) => ((item.content as Y.ContentType).type as Y.XmlElement).getAttribute('__src');

/** A tab's block anchor on the picture item, as it mints one. */
function on(item: Y.Item) {
  const at = toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ type: null, tname: null, item: { client: item.id.client, clock: item.id.clock }, assoc: 0 })));
  return { kind: 'block' as const, start: at, end: at };
}

function $textNode(node: LexicalNode, text: string): TextNode | null {
  if ($isTextNode(node)) return node.getTextContent() === text ? node : null;
  if ($isElementNode(node)) for (const child of node.getChildren()) {
    const found = $textNode(child, text);
    if (found) return found;
  }
  return null;
}

/**
 * Comments on each picture, then the agent's edit while a peer types into the block holding `typedIn`: returns where
 * each comment is (its picture's file, or 'detached') and the merged note.
 */
function editWhileTyping(note: string, edited: string, typedIn?: string): { on: Record<string, string>; merged: string; peerText?: string } {
  const doc = docOf(note);
  const comments = new DocComments(doc, storeFor());
  pictures(doc).forEach((item, i) => {
    expect(comments.create({ author: 'ada', id: `c${i}`, text: `On ${srcOf(item)}.`, anchor: on(item) })).toMatchObject({ ok: true });
  });
  comments.flush();
  const peer = typedIn ? fork(doc) : null;
  if (peer) serverWrite(peer, 'peer', () => { $textNode($getRoot(), typedIn!)!.setTextContent(`${typedIn} PEER`); });
  const target = docOf(edited);
  expect(reconcileBody(doc, bodyState(target), 'agent-push')).toBe(true);
  expect(exportDocMarkdown(doc)).toBe(exportDocMarkdown(target));
  comments.flush();
  if (peer) {
    share(peer, doc);
    comments.flush();
  }
  const where: Record<string, string> = {};
  for (const row of listComments(doc)) where[row.id] = row.status === 'anchored' ? row.picture?.src ?? '?' : 'detached';
  return { on: where, merged: exportDocMarkdown(doc) };
}

describe('a comment stays on its own file or detaches; typing beside a moved picture survives @p:mean-1 @p:agt-1', () => {
  it('a renamed picture moved past an edited caption keeps the caption, and what a peer typed in it', () => {
    const { on: where, merged } = editWhileTyping(
      'Intro.\n\n![The site](assets/site.png)\n\nA caption.\n\nTail.',
      'Intro.\n\nA caption, longer.\n\n![The studio site](assets/site.png)\n\nTail.',
      'A caption.',
    );
    expect(merged).toContain('PEER');
    expect(where.c0).toBe('assets/site.png');
  });

  it('an unchanged picture moved past an edited caption keeps the caption, and what a peer typed in it', () => {
    const { on: where, merged } = editWhileTyping(
      'Intro.\n\nA caption.\n\n![The site](assets/site.png)\n\n![The tiles](assets/tiles.png)\n\nTail.',
      'Intro.\n\n![The site](assets/site.png)\n\nA caption, longer.\n\n![The tiles](assets/tiles.png)\n\nTail.',
      'A caption.',
    );
    expect(merged).toContain('PEER');
    expect(where).toEqual({ c0: 'assets/site.png', c1: 'assets/tiles.png' });
  });

  it('a copied table row with a picture keeps the original row, and what a peer typed in it', () => {
    const row = '| ![P](assets/p.png) | Notes |';
    const { on: where, merged } = editWhileTyping(`A table.\n\n| Pic | Words |\n| --- | --- |\n${row}\n\nTail.`, `A table.\n\n| Pic | Words |\n| --- | --- |\n${row}\n${row}\n\nTail.`, 'Notes');
    expect(merged).toContain('PEER');
    expect(['assets/p.png', 'detached']).toContain(where.c0);
  });

  it('two files swapped between unchanged words keep their own comments', () => {
    const { on: where } = editWhileTyping(
      'Intro.\n\n![Slot one](assets/a.png)\n\nMiddle.\n\n![Slot two](assets/b.png)\n\nTail.',
      'Intro.\n\n![Slot one](assets/b.png)\n\nMiddle.\n\n![Slot two](assets/a.png)\n\nTail.',
    );
    expect(where.c0, 'the comment on a.png').toBe('assets/a.png');
    expect(where.c1, 'the comment on b.png').toBe('assets/b.png');
  });

  it('a picture moved and renamed, with another put in its place, keeps its comment', () => {
    const { on: where } = editWhileTyping(
      'Intro.\n\n![A](assets/a.png)\n\nMiddle.\n\nTail.',
      'Intro.\n\n![A](assets/b.png)\n\nMiddle.\n\n![A renamed](assets/a.png)\n\nTail.',
    );
    expect(where.c0).toBe('assets/a.png');
  });

  it('a new alt text on one of two copies keeps both copies and their comments', () => {
    const { on: where } = editWhileTyping(
      'X.\n\n![T](assets/t.png)\n\nY.\n\n![T](assets/t.png)\n\nZ.',
      'X.\n\n![T](assets/t.png)\n\nY.\n\n![T, renamed](assets/t.png)\n\nZ.',
    );
    expect(where).toEqual({ c0: 'assets/t.png', c1: 'assets/t.png' });
  });

  it('removing one of two copies never puts its comment on the other', () => {
    const doc = docOf('X.\n\n![T](assets/t.png)\n\nY.\n\n![T](assets/t.png)\n\nZ.');
    const comments = new DocComments(doc, storeFor());
    const [first, second] = pictures(doc);
    expect(comments.create({ author: 'ada', id: 'first', text: 'First.', anchor: on(first!) })).toMatchObject({ ok: true });
    expect(comments.create({ author: 'ada', id: 'second', text: 'Second.', anchor: on(second!) })).toMatchObject({ ok: true });
    comments.flush();
    for (const edited of ['X.\n\n![T](assets/t.png)\n\nY.\n\nZ.', 'X.\n\nY.\n\n![T](assets/t.png)\n\nZ.']) {
      const live = new Y.Doc();
      Y.applyUpdate(live, Y.encodeStateAsUpdate(doc));
      const liveComments = new DocComments(live, storeFor());
      expect(reconcileBody(live, bodyState(docOf(edited)), 'agent-push')).toBe(true);
      liveComments.flush();
      const status = Object.fromEntries(listComments(live).map((row) => [row.id, row.status]));
      expect(status, edited).toEqual({ first: 'orphaned', second: 'orphaned' });
    }
  });
});
