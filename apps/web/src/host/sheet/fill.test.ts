// Several pictures dropped, pasted or chosen at once on a Sheet go one per cell, in the order given, filling the next
// empty cells and adding rows as needed, in one update; a failed upload keeps its cell (docs/design/sheet-page.md).
// @p:note-8
import { $createTableNodeWithDimensions, $isTableNode, type TableCellNode } from '@lexical/table';
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode, type LexicalNode } from 'lexical';
import { describe, expect, it } from 'vitest';
import { createConverterEditor } from '@moss-multi/sync/converter';
import { $fillCellsWithMedia, sheetMediaFill } from './fill.ts';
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
    const anchor = editor.getEditorState().read(() => $bodyCells($sheetTable()!)[0]!.getKey());
    const fill = sheetMediaFill(editor, anchor, 3);
    expect(fill).not.toBeNull();
    fill!.add(() => medium('a'));
    fill!.add(null);
    fill!.add(() => medium('c'));
    let updates = 0;
    const stop = editor.registerUpdateListener(({ dirtyElements }) => { if (dirtyElements.size > 0) updates += 1; });
    fill!.commit((node) => {
      const cell = $bodyCells($sheetTable()!)[0]!;
      cell.append(node);
    });
    await Promise.resolve();
    editor.update(() => {}, { discrete: true });
    stop();
    expect(updates).toBe(1);
    expect(rowsOf(editor)).toEqual([TITLES, ['[a]', '', '[c]']]);
  });

  it('leaves a single picture, an ordinary note and a table that is not the Sheet\'s to moss', () => {
    const editor = sheet([TITLES, ['', '', '']]);
    const anchor = editor.getEditorState().read(() => $bodyCells($sheetTable()!)[0]!.getKey());
    expect(sheetMediaFill(editor, anchor, 3), 'not a Sheet').toBeNull();
    markSheetEditor(editor, true);
    expect(sheetMediaFill(editor, anchor, 1), 'one picture').toBeNull();
    const second = editor.getEditorState().read(() => {
      const tables = $getRoot().getChildren().filter($isTableNode);
      return tables.length;
    });
    expect(second).toBe(1);
    const outside = editor.getEditorState().read(() => $getRoot().getFirstChild()!.getKey());
    expect(sheetMediaFill(editor, outside, 3), 'outside the table').toBeNull();
  });
});
