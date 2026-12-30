// A Sheet's column widths are the note's own (docs/design/sheet-page.md). A table's `__colWidths` never rides the wire
// (per-viewer layout, A§10.9), so a Sheet's are shared beside the body (@moss-multi/sync/sheet-widths): a resize here
// writes the columns it changed, and the table takes the shared widths whenever they or its columns change, through a
// peer, an undo or a redo, or this viewer's own saved layout. With none shared, its widths are cleared and the columns
// are equal. Elsewhere this does nothing.
import type { Binding } from '@lexical/yjs';
import { COLLABORATION_TAG, type EditorState, type LexicalEditor } from 'lexical';
import { $columnIds, $sharedWidthsOf, $sheetTable, sheetWidthsMap, writeWidths } from '@moss-multi/sync/sheet-widths';
import { readIn, rendered } from './table.ts';

/** moss's column resize, which measures the columns when a drag begins and writes every column's width at its end. */
const RESIZE_TAG = 'table-column-resize';
const RESIZE_HANDLE = '[data-moss-table-resize-visible-handle]';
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

  // The widths the table showed when a drag of one of moss's column edges began (or a key on one was pressed), measured
  // as moss's resize measures them: its first row's cells.
  let shownAtDrag: Map<string, number> | null = null;
  const measure = (event: Event) => {
    if (!(event.target instanceof Element) || !event.target.closest(RESIZE_HANDLE)) return;
    shownAtDrag = null;
    if (!isSheet()) return;
    shownAtDrag = readIn(editor, () => {
      const table = $sheetTable();
      // moss wraps its tables: the node's element holds the table.
      const host = table ? editor.getElementByKey(table.getKey()) : null;
      const element = host instanceof HTMLTableElement ? host : host?.querySelector('table');
      const row = element instanceof HTMLTableElement ? Array.from(element.rows).find((tr) => tr.cells.length > 0) : null;
      if (!table || !row) return null;
      const ids = $columnIds(binding, table);
      const widths = Array.from(row.cells).map((cell) => Math.round(cell.getBoundingClientRect().width));
      return new Map(ids.flatMap((id, index) => (id === null || widths[index] === undefined ? [] : [[id, widths[index]!] as const])));
    });
  };
  const root = typeof document === 'undefined' ? null : document;
  root?.addEventListener('pointerdown', measure, true);
  root?.addEventListener('keydown', measure, true);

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
      const had = widthsIn(prevEditorState);
      // What the table showed: a drag's measured start; else its widths before, or with none, equal shares.
      const start = (tags.has(RESIZE_TAG) && shownAtDrag) || had;
      if (tags.has(RESIZE_TAG)) shownAtDrag = null;
      const own = plan?.widths ?? null;
      const changed = plan && !same(own, had && plan.ids.map((id) => (id === null ? -1 : had.get(id) ?? -1)));
      if (plan && changed && (own || had)) {
        const share = own ? own.reduce((sum, width) => sum + width, 0) / own.length : undefined;
        const before = plan.ids.map((id) => (start ? (id === null ? undefined : start.get(id)) : share));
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
      root?.removeEventListener('pointerdown', measure, true);
      root?.removeEventListener('keydown', measure, true);
      stopListener();
    },
  };
}
