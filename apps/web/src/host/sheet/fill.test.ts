// Pictures dropped, pasted or chosen on a Sheet go one per cell, in the order given, each as its upload finishes,
// filling the next empty cells and adding rows as needed; a failed upload keeps its cell (docs/design/sheet-page.md).
// Where they go is held from the drop, by the cell: a cell someone wrote in or filled meanwhile is passed over, never
// written over; a cell, column or table gone sends them on, never into the selection; until they land a leave asks
// first and a note switch waits.
// @p:note-8
import { $createTableNodeWithDimensions, $isTableNode, type TableCellNode } from '@lexical/table';
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode, type LexicalNode } from 'lexical';
import { unsavedHere } from '../collab/unacked.ts';
import { describe, expect, it } from 'vitest';
import { createConverterEditor } from '@moss-multi/sync/converter';
import { holdSheetFill } from './fill.ts';
import { SHEET_FILL_UNLANDED, sheetFillsLanded } from './landing.ts';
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
  it('fills the next empty cells in order as each lands, keeps a failed one\'s cell and adds rows', () => {
    const editor = sheet([TITLES, ['', 'Serif', ''], ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 0))!;
    fill.place(() => medium('1'));
    expect(rowsOf(editor), 'the first lands as its upload ends').toEqual([TITLES, ['[1]', 'Serif', ''], ['', '', '']]);
    for (const make of [null, () => medium('3'), () => medium('4'), () => medium('5'), () => medium('6')]) fill.place(make);
    fill.release();
    expect(rowsOf(editor)).toEqual([TITLES, ['[1]', 'Serif', ''], ['[3]', '[4]', '[5]'], ['[6]', '', '']]);
  });

  it('a cell someone writes in during the upload is passed over, never written over', () => {
    const editor = sheet([TITLES, ['', '', ''], ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 0))!;
    editor.update(() => {
      const [first, second] = $bodyCells($sheetTable()!);
      first!.getFirstChildOrThrow<ReturnType<typeof $createParagraphNode>>().append($createTextNode('Ben'));
      second!.getFirstChildOrThrow<ReturnType<typeof $createParagraphNode>>().append($createTextNode('Cy'));
    }, { discrete: true });
    for (const name of ['a', 'b']) fill.place(() => medium(name));
    fill.release();
    expect(rowsOf(editor)).toEqual([TITLES, ['Ben', 'Cy', '[a]'], ['[b]', '', '']]);
  });

  it('a cell deleted during the upload sends its pictures on to the next empty cells', () => {
    const editor = sheet([TITLES, ['', 'Serif', ''], ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 1))!;
    editor.update(() => { $bodyCells($sheetTable()!)[1]!.remove(); }, { discrete: true });
    fill.place(() => medium('a'));
    fill.release();
    expect(rowsOf(editor)).toEqual([TITLES, ['', '[a]'], ['', '', '']]);
  });

  it('the last column deleted during the upload: the pictures go on from where they were, none lost', () => {
    const editor = sheet([TITLES, ['x', 'x', 'x'], ['x', 'x', 'x'], ['x', 'x', 'x'], ['x', 'x', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 11))!;
    editor.update(() => {
      for (const row of $sheetTable()!.getChildren()) if ($isElementNode(row)) row.getLastChild()?.remove();
    }, { discrete: true });
    for (const name of ['a', 'b', 'c']) fill.place(() => medium(name));
    fill.release();
    expect(rowsOf(editor).slice(5)).toEqual([['[a]', '[b]'], ['[c]', '']]);
  });

  it('the table deleted during the upload: the pictures go on new lines at the end of the note, the selection untouched', () => {
    const editor = sheet([TITLES, ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 0))!;
    editor.update(() => {
      $sheetTable()!.remove();
      $getRoot().getFirstChildOrThrow<ReturnType<typeof $createParagraphNode>>().select(0, 5);
    }, { discrete: true });
    for (const name of ['a', 'b']) fill.place(() => medium(name));
    fill.release();
    expect(editor.getEditorState().read(() => $getRoot().getChildren().map((block) => block.getTextContent()))).toEqual(['Intro', '[a]', '[b]']);
  });

  it('two people dropping on the same cell, one after the other\'s has arrived, each get cells of their own', () => {
    const editor = sheet([TITLES, ['', '', '']]);
    markSheetEditor(editor, true);
    const ada = holdSheetFill(editor, cellKey(editor, 0))!;
    const ben = holdSheetFill(editor, cellKey(editor, 0))!;
    for (const name of ['a1', 'a2']) ada.place(() => medium(name));
    for (const name of ['b1', 'b2']) ben.place(() => medium(name));
    ada.release();
    ben.release();
    expect(rowsOf(editor)).toEqual([TITLES, ['[a1]', '[a2]', '[b1]'], ['[b2]', '', '']]);
  });

  it('until the last picture lands, leaving the page asks first and switching notes waits; a cancelled pick lets go', async () => {
    const editor = sheet([TITLES, ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 0))!;
    expect(unsavedHere()).toBe('unacked');
    let switched = false;
    const waiting = sheetFillsLanded().then(() => { switched = true; });
    fill.place(() => medium('a'));
    await Promise.resolve();
    expect(switched, 'the switch waits for the last').toBe(false);
    fill.release();
    await waiting;
    expect(switched).toBe(true);
    expect(unsavedHere()).toBeNull();
    holdSheetFill(editor, cellKey(editor, 1))!.release();
    expect(unsavedHere()).toBeNull();
    const stuck = holdSheetFill(editor, cellKey(editor, 1))!;
    await expect(sheetFillsLanded(5), 'past the wait the note stays open, saying why').rejects.toThrow(SHEET_FILL_UNLANDED);
    stuck.release();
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
