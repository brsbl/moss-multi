// Pictures dropped, pasted or chosen on a Sheet go one per cell, in the order given, filling the next empty cells and
// adding rows as needed, in one update; a failed upload keeps its cell (docs/design/sheet-page.md). Where they go is
// held from the drop: a cell someone wrote in or filled meanwhile is passed over, never written over, and until they
// land a leave asks first.
// @p:note-8
import { $createTableNodeWithDimensions, $isTableNode, type TableCellNode } from '@lexical/table';
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode, type LexicalNode } from 'lexical';
import { unsavedHere } from '../collab/unacked.ts';
import { describe, expect, it } from 'vitest';
import { createConverterEditor } from '@moss-multi/sync/converter';
import { $fillCellsWithMedia, holdSheetFill, type SheetFill } from './fill.ts';
import { $bodyCells, $sheetTable, markSheetEditor } from './table.ts';

/** A medium, as a labelled paragraph: the fill places nodes, whatever they are. */
const medium = (name: string): LexicalNode => $createParagraphNode().append($createTextNode(`[${name}]`));

function sheet(rows: string[][]) {
  const editor = createConverterEditor();
  editor.update(() => {
    $getRoot().append($createParagraphNode().append($createTextNode('Intro')));
    const table = $createTableNodeWithDimensions(rows.length, rows[0]!.length, { rows: true, columns: false });
    rows.forEach((cells, r) => cells.forEach((text, c) => {
      const cell = (table.getChildAtIndex(r) as unknown as { getChildAtIndex(i: number): TableCellNode }).getChildAtIndex(c);
      cell.clear();
      cell.append(text ? $createParagraphNode().append($createTextNode(text)) : $createParagraphNode());
    }));
    $getRoot().append(table);
  }, { discrete: true });
  return editor;
}

const rowsOf = (editor: ReturnType<typeof createConverterEditor>): string[][] => editor.getEditorState().read(() =>
  $sheetTable()!.getChildren().map((row) => ($isElementNode(row) ? row.getChildren() : []).map((cell) => ($isElementNode(cell) ? cell.getChildren().map((block) => block.getTextContent()).filter(Boolean).join('/') : ''))));

const TITLES = ['Picture', 'Type', 'Notes'];

describe('several pictures go one per cell @p:note-8', () => {
  it('fills the next empty cells in order, keeps a failed one\'s cell and adds rows', () => {
    const editor = sheet([TITLES, ['', 'Serif', ''], ['', '', '']]);
    editor.update(() => {
      const table = $sheetTable()!;
      const start = $bodyCells(table)[0]!;
      $fillCellsWithMedia(table, start, [medium('1'), null, medium('3'), medium('4'), medium('5'), medium('6')], (node) => start.append(node));
    }, { discrete: true });
    expect(rowsOf(editor)).toEqual([
      TITLES,
      ['[1]', 'Serif', ''],
      ['[3]', '[4]', '[5]'],
      ['[6]', '', ''],
    ]);
  });

  it('lands them in one update, so one undo step takes them all back', async () => {
    const editor = sheet([TITLES, ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 0))!;
    expect(fill).not.toBeNull();
    fill.add(() => medium('a'));
    fill.add(null);
    fill.add(() => medium('c'));
    let updates = 0;
    const stop = editor.registerUpdateListener(({ dirtyElements }) => { if (dirtyElements.size > 0) updates += 1; });
    commit(editor, fill);
    stop();
    expect(updates).toBe(1);
    expect(rowsOf(editor)).toEqual([TITLES, ['[a]', '', '[c]']]);
  });

  it('a cell someone writes in during the upload is passed over, never written over', () => {
    const editor = sheet([TITLES, ['', '', ''], ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 0))!;
    for (const name of ['a', 'b']) fill.add(() => medium(name));
    editor.update(() => {
      const [first, second] = $bodyCells($sheetTable()!);
      first!.getFirstChildOrThrow<ReturnType<typeof $createParagraphNode>>().append($createTextNode('Ben'));
      second!.getFirstChildOrThrow<ReturnType<typeof $createParagraphNode>>().append($createTextNode('Cy'));
    }, { discrete: true });
    commit(editor, fill);
    expect(rowsOf(editor)).toEqual([TITLES, ['Ben', 'Cy', '[a]'], ['[b]', '', '']]);
  });

  it('a cell deleted during the upload sends its pictures on to the next empty cells', () => {
    const editor = sheet([TITLES, ['', 'Serif', ''], ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 1))!;
    fill.add(() => medium('a'));
    editor.update(() => { $bodyCells($sheetTable()!)[1]!.remove(); }, { discrete: true });
    commit(editor, fill);
    expect(rowsOf(editor)).toEqual([TITLES, ['', '[a]'], ['', '', '']]);
  });

  it('two people dropping on the same cell at once each get cells of their own', () => {
    const editor = sheet([TITLES, ['', '', '']]);
    markSheetEditor(editor, true);
    const ada = holdSheetFill(editor, cellKey(editor, 0))!;
    const ben = holdSheetFill(editor, cellKey(editor, 0))!;
    for (const name of ['a1', 'a2']) ada.add(() => medium(name));
    for (const name of ['b1', 'b2']) ben.add(() => medium(name));
    commit(editor, ada);
    commit(editor, ben);
    expect(rowsOf(editor)).toEqual([TITLES, ['[a1]', '[a2]', '[b1]'], ['[b2]', '', '']]);
  });

  it('until the pictures land, leaving the page asks first; a cancelled pick lets go', () => {
    const editor = sheet([TITLES, ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 0))!;
    expect(unsavedHere()).toBe('unacked');
    fill.add(() => medium('a'));
    commit(editor, fill);
    expect(unsavedHere()).toBeNull();
    holdSheetFill(editor, cellKey(editor, 1))!.release();
    expect(unsavedHere()).toBeNull();
  });

  it('leaves an ordinary note and a place outside the Sheet\'s table to moss', () => {
    const editor = sheet([TITLES, ['', '', '']]);
    expect(holdSheetFill(editor, cellKey(editor, 0)), 'not a Sheet').toBeNull();
    markSheetEditor(editor, true);
    const outside = editor.getEditorState().read(() => $getRoot().getFirstChild()!.getKey());
    expect(holdSheetFill(editor, outside), 'outside the table').toBeNull();
    expect(editor.getEditorState().read(() => $getRoot().getChildren().filter($isTableNode).length)).toBe(1);
  });
});

/** The key of the body cell at `index`, in reading order. */
const cellKey = (editor: ReturnType<typeof createConverterEditor>, index: number): string =>
  editor.getEditorState().read(() => $bodyCells($sheetTable()!)[index]!.getKey());

/** Lands a fill as moss's drop does in the cell held: after its last block. */
function commit(editor: ReturnType<typeof createConverterEditor>, fill: SheetFill): void {
  fill.commit((node, cell) => cell.append(node));
  editor.update(() => {}, { discrete: true });
}
