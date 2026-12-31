// Placing many pictures walks on from the last one's cell: it never reads the whole grid again for each picture
// (docs/design/sheet-page.md). @p:note-8
import { $createTableNodeWithDimensions } from '@lexical/table';
import { $createParagraphNode, $createTextNode, $getRoot } from 'lexical';
import { describe, expect, it, vi } from 'vitest';
import { createConverterEditor } from '@moss-multi/sync/converter';
import * as table from './table.ts';
import { holdSheetFill } from './fill.ts';

vi.mock('./table.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('./table.ts')>();
  return { ...original, $bodyCells: vi.fn(original.$bodyCells) };
});

describe('placing many pictures @p:note-8', () => {
  it('200 pictures read the grid a few times, not once or more for each', () => {
    const editor = createConverterEditor();
    editor.update(() => { $getRoot().append($createTableNodeWithDimensions(2, 3, { rows: true, columns: false })); }, { discrete: true });
    table.markSheetEditor(editor, true);
    const first = editor.getEditorState().read(() => table.$bodyCells(table.$sheetTables()[0]!)[0]!.getKey());
    vi.mocked(table.$bodyCells).mockClear();
    const fill = holdSheetFill(editor, first)!;
    for (let index = 0; index < 200; index += 1) {
      fill.place(() => $createParagraphNode().append($createTextNode(`[${index}]`)));
    }
    fill.release();
    expect(vi.mocked(table.$bodyCells).mock.calls.length).toBeLessThanOrEqual(2);
    const filled = editor.getEditorState().read(() => table.$bodyCells(table.$sheetTables()[0]!).filter((cell) => !table.$isEmptyCell(cell)).length);
    expect(filled, 'each in a cell of its own').toBe(200);
  });
});
