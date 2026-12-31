// Two editors wired as the vendored collaboration plugin wires them (A§10.2), on a Sheet (docs/design/sheet-page.md):
// a Sheet's column widths are shared, column by column, and an ordinary note's are not; an undo takes a resize back.
// Two people's pictures landing in the same cell at the same instant both stay there, as in any table: none is lost.
// Undoing a drop takes out only its pictures: a row it added stays, with what anyone typed in it, online or not.
// Typing in a column someone deletes behaves as on any table (known; kept words cover it), so it is not asserted here.
// @p:col-1 @p:R11 @p:note-8
import { createBinding, syncLexicalUpdateToYjs, syncYjsChangesToLexical, type Provider } from '@lexical/yjs';
import {
  $createTableNodeWithDimensions, $isTableCellNode, $isTableNode, $isTableRowNode, TableNode, type TableCellNode,
} from '@lexical/table';
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode, type ElementNode, type TextNode } from 'lexical';
import { describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createConverterEditor } from '@moss-multi/sync/converter';
import { excludedPropertiesFor } from '@moss-multi/sync/excluded-properties';
import { bindRegisters } from '@moss-multi/sync/registers';
import { publishBinding } from '../collab/binding-registry.ts';
import { isOwnOrigin, syncUnderOrigin } from '../collab/origins.ts';
import { $columnIds, sheetWidthsMap } from '@moss-multi/sync/sheet-widths';
import { createBindingUndoManager, markUndoStep } from '../collab/undo.ts';
import { holdSheetFill } from './fill.ts';
import { $bodyCells, $sheetTables, markSheetEditor } from './table.ts';
import { registerSheetPaint } from './paint.ts';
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
  markSheetEditor(editor, sheet);
  const stops = [bindRegisters(editor, doc), publishBinding(editor, binding), registerSheetWidths(editor, binding, () => sheet).stop];
  stops.push(editor.registerUpdateListener(({ prevEditorState, editorState, dirtyElements, dirtyLeaves, normalizedNodes, tags }) => {
    // As the collaboration plugin does: an update Moss's history would push starts a new undo step.
    markUndoStep(binding, { prevEditorState, editorState, dirtyLeaves, dirtyElements, tags });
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
  return { doc, editor, binding, edit, read, dispose: () => { for (const stop of stops) stop(); root.unobserveDeep(observer); doc.destroy(); } };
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

/** Widths as shares of a 900 px table: the proportions every window lays them out in. */
const shape = (widths: readonly number[] | undefined) => {
  if (!widths) return widths;
  const total = widths.reduce((sum, width) => sum + width, 0);
  return widths.map((width) => Math.round((width / total) * 900));
};
const widthsOf = (person: Peer) => person.read(() => $table().getColWidths());
/** A drag of the edge after `column` by `by` px, as moss's resize writes it: every column's width, from how they showed. */
const drag = (person: Peer, column: number, by: number, shown?: readonly number[]) => person.edit(() => {
  const widths = [...(shown ?? $table().getColWidths() ?? [300, 300, 300])];
  widths[column] = widths[column]! + by;
  widths[column + 1] = widths[column + 1]! - by;
  $table().setColWidths(widths);
});

describe('a Sheet\'s column widths are shared, an ordinary note\'s stay each person\'s own @p:col-1 @p:R11', () => {
  it('a resize on a Sheet reaches the other person', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['a', 'b', 'c']]);
    try {
      drag(ada, 0, 100);
      await exchange(ada, ben);
      expect(shape(widthsOf(ben))).toEqual([400, 200, 300]);
      drag(ben, 0, -107);
      await exchange(ada, ben);
      expect(shape(widthsOf(ada))).toEqual([300, 300, 300]);
    } finally { dispose(); }
  });

  it('two people dragging different edges at once both keep theirs', async () => {
    const { ada, ben, dispose } = await pair([['A', 'B', 'C', 'D'], ['a', 'b', 'c', 'd']]);
    try {
      drag(ada, 0, 100, [300, 300, 300, 300]);
      await exchange(ada, ben);
      drag(ada, 0, 48);
      drag(ben, 2, 48);
      await exchange(ada, ben);
      expect(shape(widthsOf(ada))).toEqual([345, 105, 270, 180]);
      expect(shape(widthsOf(ben))).toEqual([345, 105, 270, 180]);
    } finally { dispose(); }
  });

  it('two people dragging different edges of a new four-column Sheet at once, in windows of different sizes, both keep theirs', async () => {
    const titles = ['A', 'B', 'C', 'D'];
    const { ada, ben, dispose } = await pair([titles, ['a', 'b', 'c', 'd']]);
    try {
      drag(ada, 0, 60, [300, 300, 300, 300]);
      drag(ben, 2, -50, [200, 200, 200, 200]);
      await exchange(ada, ben);
      const both = [360 / 300, 240 / 300, 150 / 200, 250 / 200];
      const expected = shape(both.map((share) => share * 1000));
      expect(shape(widthsOf(ada))).toEqual(expected);
      expect(shape(widthsOf(ben))).toEqual(expected);
    } finally { dispose(); }
  });

  it('an undo takes a resize back for both, to no widths after the first, and a redo brings it back', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['a', 'b', 'c']]);
    const undo = createBindingUndoManager(ada.binding);
    try {
      drag(ada, 0, 100);
      undo.stopCapturing();
      await exchange(ada, ben);
      drag(ada, 1, 100);
      await exchange(ada, ben);
      undo.undo();
      await exchange(ada, ben);
      expect(shape(widthsOf(ben))).toEqual([400, 200, 300]);
      undo.undo();
      await exchange(ada, ben);
      expect(widthsOf(ada), 'no widths: the columns are equal').toBeUndefined();
      expect(widthsOf(ben)).toBeUndefined();
      undo.redo();
      await exchange(ada, ben);
      expect(shape(widthsOf(ben))).toEqual([400, 200, 300]);
    } finally { undo.destroy(); dispose(); }
  });

  it('a width that is missing or not a number falls back to the others, and with none the columns are equal', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['a', 'b', 'c']]);
    try {
      drag(ada, 0, 100);
      await exchange(ada, ben);
      const ids = ada.read(() => $columnIds(ada.binding, $table()));
      const map = sheetWidthsMap(ada.doc);
      ada.doc.transact(() => { map.set(ids[1]!, 'wide'); map.delete(ids[2]!); });
      await exchange(ada, ben);
      expect(shape(widthsOf(ben))).toEqual([300, 300, 300]);
      ada.doc.transact(() => { map.set(ids[0]!, -3); });
      await exchange(ada, ben);
      expect(widthsOf(ben)).toBeUndefined();
    } finally { dispose(); }
  });

  it('columns and tables deleted take their widths with them, and an undo still brings a column back', async () => {
    const { ada, ben, dispose } = await pair([['A', 'B', 'C', 'D', 'E'], ['a', 'b', 'c', 'd', 'e']]);
    const undo = createBindingUndoManager(ada.binding);
    const live = () => ada.read(() => $columnIds(ada.binding, $table()));
    const stored = () => [...sheetWidthsMap(ada.doc).keys()].sort();
    const deleteColumn = (column: number) => ada.edit(() => {
      for (const row of $table().getChildren()) if ($isElementNode(row)) row.getChildAtIndex(column)?.remove();
    });
    try {
      for (let cycle = 0; cycle < 3; cycle++) {
        drag(ada, 0, 40, live().map(() => 300));
        drag(ada, 1, -40);
        deleteColumn(0);
        await exchange(ada, ben);
        expect(stored().every((id) => live().includes(id)), `cycle ${cycle}: only live columns keep widths`).toBe(true);
      }
      undo.stopCapturing();
      deleteColumn(0);
      expect(ada.read($rows)[0], 'one column left').toEqual(['E']);
      undo.undo();
      await exchange(ada, ben);
      expect(ada.read($rows)[0], 'the undo brings the column back').toEqual(['D', 'E']);
      expect(ben.read($rows)[0]).toEqual(['D', 'E']);
      ada.edit(() => $table().remove());
      await exchange(ada, ben);
      expect(stored(), 'a deleted table takes every width with it').toEqual([]);
    } finally { undo.destroy(); dispose(); }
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

describe('two people dropping pictures on a Sheet at once @p:note-8 @p:col-1', () => {
  it('pictures that land in the same cell before either person sees the other\'s both stay there, the same for both', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['', '', ''], ['', '', '']]);
    try {
      for (const [person, names] of [[ada, ['a1', 'a2']], [ben, ['b1', 'b2']]] as const) {
        const first = person.read(() => $bodyCells($sheetTables()[0]!)[0]!.getKey());
        const fill = holdSheetFill(person.editor, first)!;
        for (const name of names) fill.place(() => $createParagraphNode().append($createTextNode(`[${name}]`)));
        fill.release();
      }
      await exchange(ada, ben);
      const rows = ada.read($rows);
      expect(ben.read($rows), 'both see the same table').toEqual(rows);
      expect(rows.slice(1).flat().flatMap((cell) => cell.split('/').filter(Boolean)).sort(), 'every picture is there').toEqual(['[a1]', '[a2]', '[b1]', '[b2]']);
      expect(rows.slice(1).flat().filter((cell) => cell.split('/').filter(Boolean).length === 2), 'nothing moves: each shared cell holds both').toHaveLength(2);
    } finally { dispose(); }
  });
});

describe('undoing a drop that added a row @p:note-8 @p:col-1', () => {
  /** Each cell's non-empty paragraphs: a cell a row is added with holds an empty one before its picture. */
  const $filled = () => $rows().map((row) => row.map((cell) => cell.split('/').filter(Boolean).join('/')));
  for (const offline of [false, true]) {
    it(`takes out only the pictures, and words typed in the row it added stay in their column${offline ? ', typed offline' : ''}`, async () => {
      const { ada, ben, dispose } = await pair([TITLES, ['', '', '']]);
      const undo = createBindingUndoManager(ada.binding);
      try {
        const fill = holdSheetFill(ada.editor, ada.read(() => $bodyCells($sheetTables()[0]!)[0]!.getKey()))!;
        for (const name of ['1', '2', '3', '4']) fill.place(() => $createParagraphNode().append($createTextNode(`[${name}]`)));
        fill.release();
        await exchange(ada, ben);
        expect(ben.read($filled)).toEqual([TITLES, ['[1]', '[2]', '[3]'], ['[4]', '', '']]);
        // Ben types in the row the drop added; offline, Ada undoes before his words reach her.
        ben.edit(() => ($cell(2, 2).getFirstChildOrThrow() as ElementNode).append($createTextNode('wool')));
        if (!offline) await exchange(ada, ben);
        // Each picture is a step of its own: each undo takes back one, the last first, and each redo puts one back.
        const steps = [
          [TITLES, ['[1]', '[2]', '[3]'], ['[4]', '', 'wool']],
          [TITLES, ['[1]', '[2]', '[3]'], ['', '', 'wool']],
          [TITLES, ['[1]', '[2]', ''], ['', '', 'wool']],
          [TITLES, ['[1]', '', ''], ['', '', 'wool']],
          [TITLES, ['', '', ''], ['', '', 'wool']],
        ];
        for (let press = 1; press < steps.length; press++) {
          undo.undo();
          await exchange(ada, ben);
          expect(ada.read($filled), 'the people converge').toEqual(ben.read($filled));
          expect(ben.read($filled), `undo ${press} takes out one picture; the row and his words stay where he typed them`).toEqual(steps[press]);
        }
        expect(undo.canUndo(), 'nothing more to undo of the drop').toBe(false);
        for (let press = steps.length - 2; press >= 0; press--) {
          undo.redo();
          await exchange(ada, ben);
          expect(ben.read($filled), `a redo brings back one picture`).toEqual(steps[press]);
          expect(ada.read($filled)).toEqual(ben.read($filled));
        }
      } finally { undo.destroy(); dispose(); }
    });
  }
});

describe('people typing in a Sheet\'s cells @p:col-1', () => {
  it('two people editing the same cell keep both their words', async () => {
    const { ada, ben, dispose } = await pair([TITLES, ['a', 'serif', 'c']]);
    try {
      ada.edit(typeAt(1, 1, 0, 'big '));
      ben.edit(typeAt(1, 1, 5, ' line'));
      await expectBoth(ada, ben, [TITLES, ['a', 'big serif line', 'c']]);
    } finally { dispose(); }
  });
});

describe('typing in one table of a Sheet of several @p:note-8 @p:col-1', () => {
  it('does no width or paint work in the other tables, and a column title edit or a new table is still looked at', async () => {
    const { ada, dispose } = await pair([TITLES, ['a', 'b', 'c']]);
    // A headless editor draws nothing: each table's element is looked up, and there is none.
    vi.stubGlobal('HTMLTableElement', class {});
    const elements = vi.spyOn(ada.editor, 'getElementByKey').mockImplementation(() => null);
    const painter = registerSheetPaint(ada.editor, () => true);
    try {
      ada.edit(() => $getRoot().append($createTableNodeWithDimensions(2, 3, { rows: true, columns: false })));
      const [first, second] = ada.read(() => $sheetTables().map((table) => table.getKey()));
      const widths = vi.spyOn(TableNode.prototype, 'getColWidths');
      elements.mockClear();
      /** The tables each kind of work looked at since the last call. */
      const work = () => {
        const tables = { widths: new Set(widths.mock.contexts.map((node) => (node as unknown as { __key: string }).__key)), paint: new Set(elements.mock.calls.map(([key]) => key)) };
        widths.mockClear(); elements.mockClear();
        return tables;
      };
      for (let key = 0; key < 5; key++) ada.edit(typeAt(1, 1, 0, 'x'));
      let tables = work();
      expect(tables.widths.has(first!), 'the table typed in is looked at').toBe(true);
      expect(tables.widths.has(second!), 'no width work in the other table').toBe(false);
      expect(tables.paint.has(second!), 'no paint work in the other table').toBe(false);
      ada.edit(() => ($sheetTables()[1]!.getFirstChild() as ElementNode).getFirstChild<ElementNode>()!.getFirstChild<ElementNode>()!.append($createTextNode('Shape')));
      tables = work();
      expect(tables.paint.has(second!), 'a column title edit repaints its table').toBe(true);
      expect(tables.paint.has(first!)).toBe(false);
      ada.edit(() => $getRoot().append($createTableNodeWithDimensions(2, 2, { rows: true, columns: false })));
      tables = work();
      expect(tables.paint.has(first!) && tables.paint.has(second!), 'a new table looks at every table').toBe(true);
    } finally { painter.stop(); vi.restoreAllMocks(); vi.unstubAllGlobals(); dispose(); }
  });
});
