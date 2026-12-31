// A Sheet's column widths are the note's own (docs/design/sheet-page.md). A table's `__colWidths` never rides the wire
// (per-viewer layout, A§10.9), so a Sheet's are shared beside the body (@moss-multi/sync/sheet-widths), for each of its
// tables: a resize here writes the columns it changed, and each table takes the shared widths whenever they or its
// columns change, through a
// peer, an undo or a redo, or this viewer's own saved layout. With none shared, a table's widths are cleared and its
// columns are equal. Elsewhere this does nothing.
import type { Binding } from '@lexical/yjs';
import { COLLABORATION_TAG, type EditorState, type ElementNode, type LexicalEditor, type NodeKey } from 'lexical';
import { $columnIds, $pruneSheetWidths, $sharedWidthsOf, $sheetTables, sheetWidthsMap, writeWidths } from '@moss-multi/sync/sheet-widths';
import { readIn, rendered, touchedSheetTables } from './table.ts';

/** moss's column resize, which measures the columns when a drag begins and writes every column's width at its end. */
const RESIZE_TAG = 'table-column-resize';
const RESIZE_HANDLE = '[data-moss-table-resize-visible-handle]';
/** layout-local's restore of this viewer's widths. */
const LOCAL_LAYOUT_TAG = 'moss-local-layout';
/** A note that became a Sheet, or stopped being one, or took shared widths: its tables take the shared widths. */
export const SHEET_REFRESH_TAG = 'moss-sheet-refresh';

const same = (a: readonly number[] | null | undefined, b: readonly number[] | null | undefined): boolean =>
  (a ?? null) === (b ?? null) || (!!a && !!b && a.length === b.length && a.every((width, index) => width === b[index]));

/** The tables in `keys` (every one with none), in order. */
const $tablesIn = (keys: ReadonlySet<NodeKey> | null) => $sheetTables().filter((table) => !keys || keys.has(table.getKey()));

/** Each of those tables' column titles, by their cells' keys: what a column added or removed changes. */
const columnsIn = (state: EditorState, editor: LexicalEditor, keys: ReadonlySet<NodeKey>): string => state.read(() =>
  $tablesIn(keys).map((table) => `${table.getKey()}:${table.getFirstChild<ElementNode>()?.getChildrenKeys().join(',') ?? ''}`).join('|'), { editor });

/** Shares a Sheet's widths; `refresh` makes its tables take them now, as when the note becomes a Sheet. */
export function registerSheetWidths(editor: LexicalEditor, binding: Binding, isSheet: () => boolean): { refresh: () => void; stop: () => void } {
  const map = sheetWidthsMap(binding.doc);
  /** Each of `keys`'s tables' widths by column, as `state` had them, by the table's key; a table with none is left out. */
  const widthsIn = (state: EditorState, keys: ReadonlySet<NodeKey> | null): Map<string, Map<string, number>> => state.read(() => {
    const tables = new Map<string, Map<string, number>>();
    for (const table of $tablesIn(keys)) {
      const widths = table.getColWidths();
      if (!widths) continue;
      const ids = $columnIds(binding, table);
      tables.set(table.getKey(), new Map(ids.flatMap((id, index) => (id === null || widths[index] === undefined ? [] : [[id, widths[index]!] as const]))));
    }
    return tables;
  }, { editor });

  /** Whether one of `keys`'s tables (any, with none) shows other widths than the shared ones. */
  const stale = (keys: ReadonlySet<NodeKey> | null): boolean => readIn(editor, () =>
    $tablesIn(keys).some((table) => !same($sharedWidthsOf(binding, table), table.getColWidths())));
  // Not before the editor has a DOM (Lexical's table plugin reads each updated table's element): its first update does it.
  let drawn = false;
  const refreshTables = (keys: ReadonlySet<NodeKey> | null) => {
    if (!isSheet() || !rendered(editor) || !stale(keys)) return;
    editor.update(() => {
      for (const table of $tablesIn(keys)) {
        const shared = $sharedWidthsOf(binding, table);
        if (!same(shared, table.getColWidths())) table.setColWidths(shared ?? undefined);
      }
    }, { tag: SHEET_REFRESH_TAG });
  };
  const refresh = () => refreshTables(null);

  // The widths the tables showed when a drag of one of moss's column edges began (or a key on one was pressed), by
  // column of any table, measured as moss's resize measures them: each table's first row's cells.
  let shownAtDrag: Map<string, number> | null = null;
  const measure = (event: Event) => {
    if (!(event.target instanceof Element) || !event.target.closest(RESIZE_HANDLE)) return;
    shownAtDrag = null;
    if (!isSheet()) return;
    shownAtDrag = readIn(editor, () => {
      const shown = new Map<string, number>();
      for (const table of $sheetTables()) {
        // moss wraps its tables: the node's element holds the table.
        const host = editor.getElementByKey(table.getKey());
        const element = host instanceof HTMLTableElement ? host : host?.querySelector('table');
        const row = element instanceof HTMLTableElement ? Array.from(element.rows).find((tr) => tr.cells.length > 0) : null;
        if (!row) continue;
        const widths = Array.from(row.cells).map((cell) => Math.round(cell.getBoundingClientRect().width));
        $columnIds(binding, table).forEach((id, index) => { if (id !== null && widths[index] !== undefined) shown.set(id, widths[index]!); });
      }
      return shown.size ? shown : null;
    });
  };
  const root = typeof document === 'undefined' ? null : document;
  root?.addEventListener('pointerdown', measure, true);
  root?.addEventListener('keydown', measure, true);

  const stopListener = editor.registerUpdateListener(({ prevEditorState, editorState, dirtyElements, tags }) => {
    if (!isSheet() || !rendered(editor) || tags.has(SHEET_REFRESH_TAG)) return;
    // Only the tables the update changed: typing in one section does no work in the others. The first update with a
    // DOM looks at every table.
    const touched = drawn ? touchedSheetTables(editor, prevEditorState, editorState, dirtyElements) : null;
    drawn = true;
    if (touched?.size === 0) return;
    if (!tags.has(COLLABORATION_TAG) && !tags.has(LOCAL_LAYOUT_TAG)) {
      // This person's own change: a resize writes the columns it changed, in the table it changed.
      const plans = editorState.read(() => $tablesIn(touched).map((table) => {
        const widths = table.getColWidths();
        return { key: table.getKey(), ids: $columnIds(binding, table), widths: widths && [...widths] };
      }), { editor });
      const before = widthsIn(prevEditorState, touched);
      const dragged = tags.has(RESIZE_TAG) ? shownAtDrag : null;
      if (tags.has(RESIZE_TAG)) shownAtDrag = null;
      for (const plan of plans) {
        const had = before.get(plan.key) ?? null;
        // What the table showed: a drag's measured start; else its widths before, or with none, equal shares.
        const start = dragged || had;
        const own = plan.widths ?? null;
        const changed = !same(own, had && plan.ids.map((id) => (id === null ? -1 : had.get(id) ?? -1)));
        if (!changed || !(own || had)) continue;
        const share = own ? own.reduce((sum, width) => sum + width, 0) / own.length : undefined;
        const shown = plan.ids.map((id) => (start ? (id === null ? undefined : start.get(id)) : share));
        // A drag measures within a pixel: a column it left within one is not written.
        binding.doc.transact(() => writeWidths(map, plan.ids, shown, own && own.length === plan.ids.length ? own : null, 1), binding);
      }
      // A column or a table she removed takes its widths with it, in the same undo step.
      if (!touched || columnsIn(prevEditorState, editor, touched) !== columnsIn(editorState, editor, touched)) {
        editorState.read(() => $pruneSheetWidths(binding, binding), { editor });
      }
    }
    refreshTables(touched);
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
