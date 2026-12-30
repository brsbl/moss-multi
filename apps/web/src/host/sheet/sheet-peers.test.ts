// Two editors wired as the vendored collaboration plugin wires them (A§10.2), on a Sheet (docs/design/sheet-page.md):
// a Sheet's column widths are shared and an ordinary note's are not, and a column moved or deleted while the other
// person types in it loses none of the words the mover had not seen, sent late or after coming back online.
// @p:col-1 @p:R11 @p:note-8
import { createBinding, syncLexicalUpdateToYjs, syncYjsChangesToLexical, type Provider } from '@lexical/yjs';
import {
  $createTableNodeWithDimensions, $deleteTableColumn, $isTableCellNode, $isTableNode, $isTableRowNode, type TableCellNode, type TableNode,
} from '@lexical/table';
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode, type TextNode } from 'lexical';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createConverterEditor } from '@moss-multi/sync/converter';
import { excludedPropertiesFor } from '@moss-multi/sync/excluded-properties';
import { bindRegisters } from '@moss-multi/sync/registers';
import { publishBinding } from '../collab/binding-registry.ts';
import { isOwnOrigin, syncUnderOrigin } from '../collab/origins.ts';
import { bindColumnForwarding } from './forward.ts';
import { $moveColumnAtSelection } from './move.ts';
import { registerSheetWidths } from './widths.ts';

const noop = () => {};
const provider = {
  awareness: { getLocalState: () => null, getStates: () => new Map(), on: noop, off: noop, setLocalState: noop, setLocalStateField: noop },
  connect: noop, disconnect: noop, on: noop, off: noop,
} as unknown as Provider;
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function peer(seed: Y.Doc | undefined, sheet: boolean) {
  const doc = new Y.Doc(); const editor = createConverterEditor();
  const binding = createBinding(editor, provider, 'root', doc, new Map([['root', doc]]), excludedPropertiesFor(editor));
  const stops = [bindRegisters(editor, doc), publishBinding(editor, binding), registerSheetWidths(editor, () => sheet), bindColumnForwarding(editor, binding)];
  stops.push(editor.registerUpdateListener(({ prevEditorState, editorState, dirtyElements, dirtyLeaves, normalizedNodes, tags }) => {
    syncUnderOrigin(binding, tags, () => syncLexicalUpdateToYjs(binding, provider, prevEditorState, editorState, dirtyElements, dirtyLeaves, normalizedNodes, tags));
  }));
  const root = binding.root.getSharedType();
  const observer: Parameters<typeof root.observeDeep>[0] = (events, transaction) => {
    if (!isOwnOrigin(transaction.origin, binding)) syncYjsChangesToLexical(binding, provider, events as never, transaction.origin instanceof Y.UndoManager, noop);
  };
  root.observeDeep(observer);
  if (seed) Y.applyUpdate(doc, Y.encodeStateAsUpdate(seed));
  editor.update(noop, { discrete: true });
  const edit = (fn: () => void) => editor.update(fn, { discrete: true });
  const read = <T>(fn: () => T): T => editor.getEditorState().read(fn);
  return { doc, editor, edit, read, dispose: () => { for (const stop of stops) stop(); root.unobserveDeep(observer); doc.destroy(); } };
}
type Peer = ReturnType<typeof peer>;

async function exchange(...all: Peer[]) {
  for (let round = 0; round < 3; round++) {
    for (const from of all) for (const to of all) if (from !== to) Y.applyUpdate(to.doc, Y.encodeStateAsUpdate(from.doc, Y.encodeStateVector(to.doc)));
    await settle();
  }
}

const $table = (): TableNode => $getRoot().getChildren().find($isTableNode)!;
const $cell = (row: number, column: number): TableCellNode => {
  const node = $table().getChildAtIndex(row);
  const cell = $isTableRowNode(node) ? node.getChildAtIndex(column) : null;
  if (!$isTableCellNode(cell)) throw new Error(`no cell ${row}:${column}`);
  return cell;
};
const $leaf = (row: number, column: number): TextNode => {
  const leaf = $cell(row, column).getAllTextNodes()[0];
  if (!leaf) throw new Error(`no text in ${row}:${column}`);
  return leaf;
};

/** Every row's cells, each as its paragraphs' text joined by `/`. */
const $rows = (): string[][] => $table().getChildren().map((row) => ($isElementNode(row) ? row.getChildren() : []).map((cell) =>
  ($isElementNode(cell) ? cell.getChildren() : []).map((block) => block.getTextContent()).join('/')));

/** A note with a title row and the given body rows, seeded by a third client so neither person owns it. */
async function pair(rows: string[][], sheet = true) {
  const seeder = peer(undefined, sheet);
  seeder.edit(() => {
    const table = $createTableNodeWithDimensions(rows.length, rows[0]!.length, { rows: true, columns: false });
    rows.forEach((cells, r) => cells.forEach((text, c) => {
      const cell = (table.getChildAtIndex(r) as unknown as { getChildAtIndex(i: number): TableCellNode }).getChildAtIndex(c);
      cell.clear();
      cell.append($createParagraphNode().append($createTextNode(text)));
    }));
    $getRoot().append(table);
  });
  const ada = peer(seeder.doc, sheet); const ben = peer(seeder.doc, sheet);
  await settle();
  return { ada, ben, dispose: () => { ada.dispose(); ben.dispose(); seeder.dispose(); } };
}

/** Ada moves the column at `column` one place in `direction`, from a caret in its first body cell. */
const moveColumn = (column: number, direction: -1 | 1) => () => {
  $leaf(1, column).select(0, 0);
  expect($moveColumnAtSelection(direction)).toBe(true);
};
const typeAt = (row: number, column: number, offset: number, text: string) => () => $leaf(row, column).spliceText(offset, 0, text);

async function expectBoth(ada: Peer, ben: Peer, rows: string[][]) {
  await exchange(ada, ben);
  expect(ada.read($rows), 'the people converge').toEqual(ben.read($rows));
  expect(ben.read($rows)).toEqual(rows);
  const reopened = peer(ben.doc, true);
  try {
    await settle();
    expect(reopened.read($rows), 'a later reader sees the same table').toEqual(rows);
  } finally { reopened.dispose(); }
}

const TITLES = ['Picture', 'Type', 'Notes'];

describe('a Sheet\'s column widths are shared, an ordinary note\'s stay each person\'s own @p:col-1 @p:R11', () => {
  it('a resize on a Sheet reaches the other person', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['a', 'b', 'c']]);
    try {
      ada.edit(() => $table().setColWidths([400, 200, 300]));
      await exchange(ada, ben);
      expect(ben.read(() => $table().getColWidths())).toEqual([400, 200, 300]);
      ben.edit(() => $table().setColWidths([300, 300, 300]));
      await exchange(ada, ben);
      expect(ada.read(() => $table().getColWidths())).toEqual([300, 300, 300]);
    } finally { dispose(); }
  });

  it('an ordinary note keeps each person\'s own widths', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['a', 'b', 'c']], false);
    try {
      ada.edit(() => $table().setColWidths([400, 200, 300]));
      await exchange(ada, ben);
      expect(ben.read(() => $table().getColWidths())).not.toEqual([400, 200, 300]);
    } finally { dispose(); }
  });
});

describe('Move left and Move right keep the words of someone typing in the column @p:col-1', () => {
  it('moves a column for both people', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['a', 'b', 'c']]);
    try {
      ada.edit(moveColumn(1, 1));
      await expectBoth(ada, ben, [['Picture', 'Notes', 'Type'], ['a', 'c', 'b']]);
      ben.edit(moveColumn(2, -1));
      await expectBoth(ada, ben, [TITLES, ['a', 'b', 'c']]);
    } finally { dispose(); }
  });

  it('typing not yet sent when the column moves lands in the moved cell', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['a', 'serif', 'c']]);
    try {
      ben.edit(typeAt(1, 1, 5, ' line'));
      ada.edit(moveColumn(1, 1));
      await expectBoth(ada, ben, [['Picture', 'Notes', 'Type'], ['a', 'c', 'serif line']]);
    } finally { dispose(); }
  });

  it('typing in the middle of the text lands at the same place', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['a', 'one serif', 'c']]);
    try {
      ben.edit(typeAt(1, 1, 3, ' huge'));
      ada.edit(moveColumn(1, -1));
      await expectBoth(ada, ben, [['Type', 'Picture', 'Notes'], ['one huge serif', 'a', 'c']]);
    } finally { dispose(); }
  });

  it('a new line typed in the cell lands in the moved cell', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['a', 'b', 'c']]);
    try {
      ben.edit(() => $cell(1, 1).append($createParagraphNode().append($createTextNode('second'))));
      ada.edit(moveColumn(1, 1));
      await expectBoth(ada, ben, [['Picture', 'Notes', 'Type'], ['a', 'c', 'b/second']]);
    } finally { dispose(); }
  });

  it('words the mover had already seen are not doubled', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['a', 'b', 'c']]);
    try {
      ben.edit(typeAt(1, 1, 1, 'X'));
      await exchange(ada, ben);
      ada.edit(moveColumn(1, 1));
      await expectBoth(ada, ben, [['Picture', 'Notes', 'Type'], ['a', 'c', 'bX']]);
    } finally { dispose(); }
  });

  it('coming back from offline after two moves, the words follow the column', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['a', 'b', 'c']]);
    try {
      ben.edit(typeAt(1, 1, 1, 'Y'));
      ben.edit(typeAt(1, 1, 2, 'Z'));
      ada.edit(moveColumn(1, 1));
      ada.edit(moveColumn(2, -1));
      ada.edit(moveColumn(1, -1));
      await expectBoth(ada, ben, [['Type', 'Picture', 'Notes'], ['bYZ', 'a', 'c']]);
    } finally { dispose(); }
  });

  it('a column deleted while someone types in it converges for both', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['a', 'b', 'c']]);
    try {
      ben.edit(typeAt(1, 1, 1, 'W'));
      ada.edit(() => $deleteTableColumn($table(), 1));
      await exchange(ada, ben);
      expect(ada.read($rows)).toEqual(ben.read($rows));
      expect(ben.read($rows)).toEqual([['Picture', 'Notes'], ['a', 'c']]);
    } finally { dispose(); }
  });

  it('two people editing the same cell keep both their words', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['a', 'serif', 'c']]);
    try {
      ada.edit(typeAt(1, 1, 0, 'big '));
      ben.edit(typeAt(1, 1, 5, ' line'));
      await expectBoth(ada, ben, [TITLES, ['a', 'big serif line', 'c']]);
    } finally { dispose(); }
  });
});
