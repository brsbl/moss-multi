// A Sheet's column widths are the note's own (docs/design/sheet-page.md). A table's `__colWidths` never rides the wire
// (per-viewer layout, A§10.9), so on a Sheet's table they are mirrored into a state that does: a resize writes the
// state, and a peer's resize, an undo or this viewer's restored local layout reads it back. Elsewhere this does nothing.
import { TableNode } from '@lexical/table';
import { $getState, $hasUpdateTag, $setState, COLLABORATION_TAG, type LexicalEditor } from 'lexical';
import { sheetWidthsState } from '@moss-multi/sync/converter';
import { $isSheetTable, $sheetTable, readIn } from './table.ts';

/** layout-local's restore of this viewer's widths. */
const LOCAL_LAYOUT_TAG = 'moss-local-layout';
/** A note that became a Sheet, or stopped being one, or took a peer's or an undo's widths: its table takes the shared widths. */
export const SHEET_REFRESH_TAG = 'moss-sheet-refresh';

const same = (a: readonly number[] | null | undefined, b: readonly number[] | null | undefined): boolean =>
  a === b || (!!a && !!b && a.length === b.length && a.every((width, index) => width === b[index]));

export function registerSheetWidths(editor: LexicalEditor, isSheet: () => boolean): () => void {
  const stopTransform = editor.registerNodeTransform(TableNode, (table) => {
    if (!isSheet() || !$isSheetTable(table)) return;
    const shared = $getState(table, sheetWidthsState);
    const own = table.getColWidths() ?? null;
    if ($hasUpdateTag(COLLABORATION_TAG) || $hasUpdateTag(LOCAL_LAYOUT_TAG) || $hasUpdateTag(SHEET_REFRESH_TAG)) {
      if (shared && !same(shared, own)) table.setColWidths([...shared]);
      return;
    }
    if (own && own.length > 0 && !same(own, shared)) $setState(table, sheetWidthsState, [...own]);
  });
  // A peer's update and an undo skip transforms: once one lands, the table takes the widths it brought. A local resize
  // has already written them to the state, so only those leave the table behind.
  const stopListener = editor.registerUpdateListener(({ tags }) => {
    // Not before the editor has a DOM: Lexical's table plugin reads each updated table's element.
    if (!isSheet() || tags.has(SHEET_REFRESH_TAG) || editor.getRootElement() === null) return;
    const stale = readIn(editor, () => {
      const table = $sheetTable();
      const shared = table ? $getState(table, sheetWidthsState) : null;
      return !!table && !!shared && !same(shared, table.getColWidths() ?? null);
    });
    if (stale) editor.update(() => $sheetTable()?.markDirty(), { tag: SHEET_REFRESH_TAG });
  });
  return () => {
    stopListener();
    stopTransform();
  };
}
