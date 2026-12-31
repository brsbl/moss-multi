// Every copy reads a kept block the same (T9.57): what an update does on a copy depends only on the update and the
// note, never on what that copy did before. Two open copies and a fresh load agree on a property taken off a kept
// block by an undo, and on kept words with no text node of their own that two people format at once.
import { $isListItemNode } from '@lexical/list';
import { $getRoot, $getSelection, $isRangeSelection, $isTextNode, type ElementNode, type LexicalEditor, type TextFormatType } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { LiveClient } from './live-client.ts';
import { $ancestor, $textWith, blocksHolding, edit, removeHolding, room, settle, typeAfter } from './keep-harness.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const CY = { id: 'cy', name: 'Cy', role: 'editor' };

/** The screen: each block's text nodes, with their format. */
const screen = (editor: LexicalEditor): string => editor.getEditorState().read(() => $getRoot().getChildren()
  .map((block) => '[' + (block as ElementNode).getChildren().map((node) => ($isTextNode(node) ? JSON.stringify(node.getTextContent()) + '/' + node.getFormat() : node.getType())).join(',') + ']').join(' '));

async function fresh(opened: Parameters<typeof LiveClient.open>[0]): Promise<LiveClient> {
  const client = await LiveClient.open(opened, CY);
  await client.settle();
  return client;
}

describe('copies of a kept block agree', () => {
  // Every copy agrees on a kept block's properties after her undo. A spared block keeps the only value of one, on
  // every copy, hers too. She can still change it by hand.
  const cases = [
    {
      label: "a list item's check",
      markdown: 'Intro.\n\n- First item\n- Second item\n\nTail.\n',
      line: 'Second item',
      unit: 'list item' as const,
      outer: false,
      set: () => {
        const item = $ancestor($textWith('BEN'), (type) => type === 'listitem');
        if (!$isListItemNode(item)) throw new Error('no list item');
        item.setChecked(true);
      },
      byHand: () => {
        const item = $ancestor($textWith('BEN'), (type) => type === 'listitem');
        if (!$isListItemNode(item)) throw new Error('no list item');
        item.setChecked(false);
      },
      key: '__checked',
      value: true,
      // The item is spared with its properties, so the check stays.
      undone: true as unknown,
      after: false,
    },
    {
      label: "a callout's priority",
      markdown: 'Intro.\n\n' + '\u0060\u0060\u0060' + 'moss-callout\npriority\nShip the second line.\n' + '\u0060\u0060\u0060' + '\n\nTail.\n',
      line: 'Ship the second line.',
      unit: 'line' as const,
      outer: true,
      set: () => {
        const callout = $ancestor($textWith('BEN'), (type) => type === 'callout') as unknown as { setLevel(level: string): void } | null;
        if (!callout) throw new Error('no callout');
        callout.setLevel('high');
      },
      byHand: () => {
        const callout = $ancestor($textWith('BEN'), (type) => type === 'callout') as unknown as { setLevel(level: string): void } | null;
        if (!callout) throw new Error('no callout');
        callout.setLevel('low');
      },
      key: '__level',
      value: 'high',
      // The callout comes back by its words, not spared, so the undo takes the priority off on every copy.
      undone: undefined as unknown,
      after: 'low',
    },
  ];
  for (const c of cases) {
    it('on ' + c.label + ' her undo would take off it', async () => {
      const { opened, ada, ben } = await room(c.markdown);
      typeAfter(ben.editor, c.line, ' BEN');
      await ben.settle();
      removeHolding(ada.editor, c.line, c.unit);
      await ada.up();
      await ben.up();
      await settle(ada, ben);
      const kept = (doc: Y.Doc) => (c.outer ? blocksHolding(doc, 'BEN')[0] : blocksHolding(doc, 'BEN').at(-1));
      const props = (doc: Y.Doc) => {
        const block = kept(doc);
        return block ? Object.fromEntries([...(block.content as Y.ContentType).type._map].filter(([, item]) => !item.deleted).map(([key, item]) => [key, item.content.getContent().at(-1)])) : null;
      };
      expect(props(opened.dobj.document), 'the block is kept').not.toBeNull();
      ada.undo.stopCapturing();
      edit(ada.editor, c.set);
      await settle(ada, ben);
      expect(props(ben.doc)).toMatchObject({ [c.key]: c.value });
      ada.undo.stopCapturing();
      ada.undo.undo();
      await vi.advanceTimersByTimeAsync(0);
      await settle(ada, ben);
      let cy = await fresh(opened);
      const mine = props(ada.doc);
      expect(mine?.[c.key], 'her copy').toEqual(c.undone);
      expect(props(ben.doc), 'his copy').toEqual(mine);
      expect(props(opened.dobj.document), 'the server').toEqual(mine);
      expect(props(cy.doc), 'a fresh load').toEqual(mine);
      expect(screen(ada.editor), 'her screen').toBe(screen(cy.editor));
      expect(screen(ben.editor), 'his screen').toBe(screen(cy.editor));
      cy.dispose();
      // By hand.
      edit(ada.editor, c.byHand);
      await settle(ada, ben);
      cy = await fresh(opened);
      expect(props(ada.doc)?.[c.key], 'changed by hand').toEqual(c.after);
      expect(props(ben.doc)).toEqual(props(ada.doc));
      expect(props(cy.doc)).toEqual(props(ada.doc));
      cy.dispose();
    });
  }

  it('her undo of a first check on a kept item is spent there: it does not run on into her earlier typing', async () => {
    const { ada, ben } = await room('Intro.\n\n- First item\n- Second item\n\nTail.\n');
    typeAfter(ben.editor, 'Second item', ' BEN');
    await ben.settle();
    removeHolding(ada.editor, 'Second item', 'list item');
    await ada.up();
    await ben.up();
    await settle(ada, ben);
    ada.undo.stopCapturing();
    typeAfter(ada.editor, 'Tail.', ' EARLIER');
    await settle(ada, ben);
    ada.undo.stopCapturing();
    edit(ada.editor, () => {
      const item = $ancestor($textWith('BEN'), (type) => type === 'listitem');
      if (!$isListItemNode(item)) throw new Error('no list item');
      item.setChecked(true);
    });
    await settle(ada, ben);
    ada.undo.undo();
    await vi.advanceTimersByTimeAsync(0);
    await settle(ada, ben);
    expect(screen(ada.editor), 'her earlier typing stays').toContain('EARLIER');
    expect(screen(ben.editor)).toContain('EARLIER');
  });

  for (const [label, theirs] of [['bold and italic', 'italic'], ['both bold', 'bold']] as const) {
    it('on kept words with no text node of their own that two people format at once: ' + label, async () => {
      const { opened, ada, ben } = await room('Intro.\n\nAlpha beta.\n\nTail.\n');
      typeAfter(ben.editor, 'Alpha beta.', ' BEN');
      await ben.settle();
      edit(ada.editor, () => {
        const line = $getRoot().getChildAtIndex<ElementNode>(1)!;
        line.select(0, line.getChildrenSize());
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.removeText();
      });
      await ada.up();
      await ben.up();
      await settle(ada, ben);
      const format = (editor: LexicalEditor, kind: TextFormatType) => edit(editor, () => {
        const line = $getRoot().getChildAtIndex<ElementNode>(1)!;
        line.select(0, line.getChildrenSize());
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.formatText(kind);
      });
      format(ada.editor, 'bold');
      format(ben.editor, theirs);
      await ada.settle();
      await ben.settle();
      await settle(ada, ben);
      await settle(ada, ben);
      const cy = await fresh(opened);
      expect(screen(ada.editor), 'her screen').toBe(screen(cy.editor));
      expect(screen(ben.editor), 'his screen').toBe(screen(cy.editor));
      expect(screen(cy.editor)).toContain('BEN');
      cy.dispose();
    });
  }
});
