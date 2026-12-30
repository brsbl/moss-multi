// A Sheet's column widths are the note's own (docs/design/sheet-page.md). A table's `__colWidths` never rides the wire
// (per-viewer layout, A§10.9), so a Sheet's are shared beside the body (@moss-multi/sync/sheet-widths): a resize here
// writes the columns it changed, and the table takes the shared widths whenever they or its columns change, through a
// peer, an undo or a redo, or this viewer's own saved layout. With none shared, its widths are cleared and the columns
// are equal. Elsewhere this does nothing.
import type { Binding } from '@lexical/yjs';
import { COLLABORATION_TAG, type EditorState, type LexicalEditor } from 'lexical';
import { $columnIds, $sharedWidthsOf, $sheetTable, sheetWidthsMap, writeWidths } from '@moss-multi/sync/sheet-widths';
import { readIn, rendered } from './table.ts';

/** layout-local's restore of this viewer's widths. */
const LOCAL_LAYOUT_TAG = 'moss-local-layout';
/** A note that became a Sheet, or stopped being one, or took shared widths: its table takes the shared widths. */
export const SHEET_REFRESH_TAG = 'moss-sheet-refresh';

const same = (a: readonly number[] | null | undefined, b: readonly number[] | null | undefined): boolean =>
  (a ?? null) === (b ?? null) || (!!a && !!b && a.length === b.length && a.every((width, index) => width === b[index]));

/** Shares a Sheet's widths; `refresh` makes the table take them now, as when the note becomes a Sheet. */
export function registerSheetWidths(editor: LexicalEditor, binding: Binding, isSheet: () => boolean): { refresh: () => void; stop: () => void } {
  const map = sheetWidthsMap(binding.doc);
  /** A table's widths by column, as `state` had them; null when it had none. */
  const widthsIn = (state: EditorState): Map<string, number> | null => state.read(() => {
    const table = $sheetTable();
    const widths = table?.getColWidths();
    if (!table || !widths) return null;
    const ids = $columnIds(binding, table);
    return new Map(ids.flatMap((id, index) => (id === null || widths[index] === undefined ? [] : [[id, widths[index]!] as const])));
  }, { editor });

  /** Whether the table shows other widths than the shared ones. */
  const stale = (): boolean => readIn(editor, () => {
    const table = $sheetTable();
    return !!table && !same($sharedWidthsOf(binding, table), table.getColWidths());
  });
  // Not before the editor has a DOM (Lexical's table plugin reads each updated table's element): its first update does it.
  const refresh = () => {
    if (!isSheet() || !rendered(editor) || !stale()) return;
    editor.update(() => {
      const table = $sheetTable();
      if (table) table.setColWidths($sharedWidthsOf(binding, table) ?? undefined);
    }, { tag: SHEET_REFRESH_TAG });
  };

  const stopListener = editor.registerUpdateListener(({ prevEditorState, editorState, tags }) => {
    if (!isSheet() || !rendered(editor) || tags.has(SHEET_REFRESH_TAG)) return;
    if (!tags.has(COLLABORATION_TAG) && !tags.has(LOCAL_LAYOUT_TAG)) {
      // This person's own change: a resize writes the columns it changed.
      const plan = editorState.read(() => {
        const table = $sheetTable();
        if (!table) return null;
        const widths = table.getColWidths();
        return { ids: $columnIds(binding, table), widths: widths && [...widths] };
      }, { editor });
      const before = widthsIn(prevEditorState);
      const own = plan?.widths ?? null;
      const changed = plan && !same(own, before && plan.ids.map((id) => (id === null ? -1 : before.get(id) ?? -1)));
      if (plan && changed && (own || before)) {
        binding.doc.transact(() => writeWidths(map, plan.ids, before, own && own.length === plan.ids.length ? own : null), binding);
      }
    }
    refresh();
  });
  // An undo, a redo or a peer's resize changes only the shared widths: the table follows.
  const onShared = () => queueMicrotask(refresh);
  map.observe(onShared);
  return {
    refresh,
    stop: () => {
      map.unobserve(onShared);
      stopListener();
    },
  };
}
