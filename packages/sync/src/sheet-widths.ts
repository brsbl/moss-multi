// A Sheet's shared column widths (docs/design/sheet-page.md). A table's `__colWidths` never rides the wire (per-viewer
// layout, A§10.9); a Sheet's widths are the note's own, so they live beside the body in a map of their own, one entry per
// column of each of its tables, keyed by the Yjs identity of the column's title cell. Two people resizing different columns write different
// entries and both keep theirs; a column added or removed takes its entry with it; an entry that is missing or not a
// width falls back to the others' average, and with none the columns are equal. Being outside the body, the map is
// never part of a block a push or a restore compares, so a server that does not know it leaves the table alone.
import type { Binding } from '@lexical/yjs';
import { $getRoot, $isElementNode, type ElementNode, type LexicalEditor, type LexicalNode } from 'lexical';
import { getState } from 'yjs';
import type * as Y from 'yjs';
import { isSheetPage, readFrontmatter } from '@moss-multi/core/frontmatter';

/** The doc's root holding the shared widths. */
export const SHEET_WIDTHS = 'sheetWidths';

export const sheetWidthsMap = (doc: Y.Doc): Y.Map<unknown> => doc.getMap(SHEET_WIDTHS);

interface Widths {
  getColWidths(): readonly number[] | undefined;
  setColWidths(widths: readonly number[] | undefined): unknown;
}
type TableLike = ElementNode & Widths;

const isTable = (node: LexicalNode | null | undefined): node is TableLike => !!node && node.getType() === 'table' && $isElementNode(node);

/** A Sheet's tables: every table at the top level of the note, in order. */
export const $sheetTables = (): TableLike[] => $getRoot().getChildren().filter(isTable);

/** The widest a column is kept: a larger number writes back to the file as an exponent (1e+21) no reader takes. */
export const MAX_SHEET_WIDTH = 10_000;

const isWidth = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
const capped = (width: number): number => Math.min(MAX_SHEET_WIDTH, width);

/** Each column's identity: its cell in the table's first row, as Yjs knows it; null for a cell not yet synced. */
export function $columnIds(binding: Binding, table: ElementNode): (string | null)[] {
  const row = table.getFirstChild();
  if (!$isElementNode(row)) return [];
  return row.getChildren().map((cell) => {
    const item = binding.collabNodeMap.get(cell.getKey())?.getSharedType()._item;
    return item ? `${item.id.client}:${item.id.clock}` : null;
  });
}

/** The widths shared for `ids`, a missing one as the others' average; null when none is shared. */
export function sharedWidths(map: Y.Map<unknown>, ids: readonly (string | null)[]): number[] | null {
  const values = ids.map((id) => (id === null ? undefined : map.get(id)));
  const known = values.filter(isWidth).map(capped);
  if (!ids.length || !known.length) return null;
  const average = Math.round(known.reduce((sum, width) => sum + width, 0) / known.length);
  return values.map((value) => (isWidth(value) ? capped(value) : average));
}

/** The widths shared for a table. */
export const $sharedWidthsOf = (binding: Binding, table: ElementNode): number[] | null =>
  sharedWidths(sheetWidthsMap(binding.doc), $columnIds(binding, table));

/** A column a resize left as it was: within `tolerance` px (a browser's drag measures within a pixel, as moss rounds). */
const near = (a: number, b: number, tolerance: number): boolean => Math.abs(a - b) <= tolerance;

/** What the first widths written add up to: the blocks lane's width, so a reader that lays a file's widths out as
 * pixels shows them at a note's width. */
const FIRST_TOTAL = 960;

/**
 * What a resize writes to the map, from the widths the table showed when it began (`before`, by column; undefined for
 * one it did not show) to `after`: only the columns it changed (a drag between two columns changes those two), in
 * proportion with what the map holds, which the table showed. So people dragging other columns at once, in windows of
 * any size, each keep theirs. Widths removed clear every column.
 */
export function writeWidths(
  map: Y.Map<unknown>, ids: readonly (string | null)[], before: readonly (number | undefined)[], after: readonly number[] | null,
  tolerance = 0,
): void {
  if (!after) {
    for (const id of ids) if (id !== null && map.has(id)) map.delete(id);
    return;
  }
  const changed = ids.flatMap((id, index) => {
    const was = before[index];
    const width = after[index];
    return id !== null && isWidth(width) && !(isWidth(was) && near(was, width, tolerance)) ? [index] : [];
  });
  if (!changed.length) return;
  // The map's scale against this window's: what it holds for the columns shown, against how wide they showed.
  const stored = sharedWidths(map, ids);
  let shown = 0;
  let held = 0;
  before.forEach((width, index) => {
    if (!isWidth(width)) return;
    shown += width;
    held += stored ? stored[index]! : 0;
  });
  const scale = shown > 0 ? (stored ? held : FIRST_TOTAL) / shown : 1;
  const next = new Map<number, number>(changed.map((index) => [index, capped(Math.max(1, Math.round(after[index]! * scale)))]));
  // A column the map holds nothing for shows the others' average. A write that moves that average (one that changes
  // the columns' total, as the table's right edge does) leaves those columns at the widths they showed.
  const inferred = ids.flatMap((id, index) => (id !== null && !next.has(index) && !isWidth(map.get(id)) && isWidth(before[index]) ? [index] : []));
  if (inferred.length) {
    const known = ids.flatMap((id, index) => {
      const width = next.get(index) ?? (id === null ? undefined : map.get(id));
      return isWidth(width) ? [capped(width)] : [];
    });
    const average = Math.round(known.reduce((sum, width) => sum + width, 0) / known.length);
    const showed = (index: number) => capped(Math.max(1, Math.round(before[index]! * scale)));
    if (inferred.some((index) => !near(showed(index), average, 1))) for (const index of inferred) next.set(index, showed(index));
  }
  for (const [index, width] of next) {
    const id = ids[index]!;
    if (map.get(id) !== width) map.set(id, width);
  }
}

/**
 * Clears the widths of columns no table has any more: an entry whose title cell the doc already holds (Yjs never
 * revives an item) but that is no column of a table now. One the doc has not received yet, a peer's new column, stays.
 * Written under `origin`, so it is undone with the edit that removed the column.
 */
export function $pruneSheetWidths(binding: Binding, origin: unknown): void {
  const map = sheetWidthsMap(binding.doc);
  if (!map.size) return;
  const live = new Set($sheetTables().flatMap((table) => $columnIds(binding, table)));
  const gone = [...map.keys()].filter((id) => {
    if (live.has(id)) return false;
    const [client, clock] = id.split(':').map(Number);
    return Number.isInteger(client) && Number.isInteger(clock) && clock! < getState(binding.doc.store, client!);
  });
  if (gone.length) binding.doc.transact(() => { for (const id of gone) map.delete(id); }, origin);
}

/** The shared widths a server editor took when it read the doc, by column of any table; null when it took none. */
const taken = new WeakMap<LexicalEditor, ReadonlyMap<string, number> | null>();

/**
 * A server editor bound to `binding` takes a Sheet's shared widths into its tables, as a browser's does, so an export
 * writes them, a version keeps them and a push or a restore compares the tables with them.
 */
export function hydrateSheetWidths(editor: LexicalEditor, binding: Binding): void {
  taken.set(editor, null);
  if (!isSheetPage(readFrontmatter(binding.doc))) return;
  editor.update(() => {
    const took = new Map<string, number>();
    for (const table of $sheetTables()) {
      const ids = $columnIds(binding, table);
      const widths = sharedWidths(sheetWidthsMap(binding.doc), ids);
      if (widths) ids.forEach((id, index) => { if (id !== null) took.set(id, widths[index]!); });
      table.setColWidths(widths ?? undefined);
    }
    if (took.size) taken.set(editor, took);
  }, { discrete: true, skipTransforms: true });
}

/** After a server write: the widths it gave a Sheet's tables (a pushed file's, a restored version's) become the shared ones. */
export function landSheetWidths(editor: LexicalEditor, binding: Binding): void {
  if (!isSheetPage(readFrontmatter(binding.doc))) return;
  const plans = editor.getEditorState().read(() =>
    $sheetTables().map((table) => ({ ids: $columnIds(binding, table), after: table.getColWidths() ?? null })));
  const before = taken.get(editor) ?? null;
  // A write that removed every table still takes their widths with them.
  if (!plans.length && !before?.size) return;
  const map = sheetWidthsMap(binding.doc);
  binding.doc.transact(() => {
    for (const plan of plans) {
      const after = plan.after && plan.after.length === plan.ids.length ? plan.after : null;
      // A column whose width was only inferred keeps the width it showed when the write changes another's.
      if (after?.some((width, index) => plan.ids[index] !== null && before?.get(plan.ids[index]!) !== width)) {
        plan.ids.forEach((id) => {
          const shown = id === null ? undefined : before?.get(id);
          if (id !== null && !map.has(id) && isWidth(shown)) map.set(id, Math.round(shown));
        });
      }
      // The file's widths are the map's own: as written, against what was taken (none taken: every one written).
      writeWidths(map, plan.ids, plan.ids.map((id) => (id === null ? undefined : before?.get(id))), after);
    }
    // A column the write removed takes its width with it.
    const kept = new Set(plans.flatMap((plan) => plan.ids));
    for (const id of before?.keys() ?? []) if (!kept.has(id) && map.has(id)) map.delete(id);
  });
}
