// A Sheet's shared column widths (docs/design/sheet-page.md). A table's `__colWidths` never rides the wire (per-viewer
// layout, A§10.9); a Sheet's widths are the note's own, so they live beside the body in a map of their own, one entry per
// column, keyed by the Yjs identity of the column's title cell. Two people resizing different columns write different
// entries and both keep theirs; a column added or removed takes its entry with it; an entry that is missing or not a
// width falls back to the others' average, and with none the columns are equal. Being outside the body, the map is
// never part of a block a push or a restore compares, so a server that does not know it leaves the table alone.
import type { Binding } from '@lexical/yjs';
import { $getRoot, $isElementNode, type ElementNode, type LexicalEditor, type LexicalNode } from 'lexical';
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

/** The Sheet's table: the first table at the top level of the note. */
export function $sheetTable(): TableLike | null {
  for (const child of $getRoot().getChildren()) if (isTable(child)) return child;
  return null;
}

const isWidth = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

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
  const known = values.filter(isWidth);
  if (!ids.length || !known.length) return null;
  const average = Math.round(known.reduce((sum, width) => sum + width, 0) / known.length);
  return values.map((value) => (isWidth(value) ? value : average));
}

/** The widths shared for a table. */
export const $sharedWidthsOf = (binding: Binding, table: ElementNode): number[] | null =>
  sharedWidths(sheetWidthsMap(binding.doc), $columnIds(binding, table));

/** Widths a resize left a column at: within a pixel, as moss rounds them. */
const near = (a: number, b: number): boolean => Math.abs(a - b) <= 1;

/**
 * What a change of a table's widths from `before` to `after` (both by column identity) writes to the map: only the
 * columns whose width changed, in the map's own scale (a resize measures this window, the map may hold another's).
 * Widths removed clear every column. With nothing before, the columns a resize left at their equal share are unchanged.
 */
export function writeWidths(
  map: Y.Map<unknown>, ids: readonly (string | null)[], before: ReadonlyMap<string, number> | null, after: readonly number[] | null,
): void {
  if (!after) {
    for (const id of ids) if (id !== null && map.has(id)) map.delete(id);
    return;
  }
  const share = before ? null : mostCommon(after);
  const changed: number[] = [];
  const kept: number[] = [];
  ids.forEach((id, index) => {
    const width = after[index];
    if (id === null || !isWidth(width)) return;
    const was = before ? before.get(id) : share;
    if (was !== undefined && was !== null && near(was, width)) kept.push(index);
    else changed.push(index);
  });
  if (!changed.length) return;
  // The scale: what the map holds for the columns this resize left alone, against what this window shows for them.
  let shown = 0;
  let stored = 0;
  for (const index of kept) {
    const value = map.get(ids[index]!);
    if (!isWidth(value)) continue;
    shown += after[index]!;
    stored += value;
  }
  const scale = shown > 0 ? stored / shown : 1;
  // With no entry yet, the columns left alone get one too: they are what the resize measured the others against.
  const establish = !ids.some((id) => id !== null && isWidth(map.get(id)));
  for (const index of establish ? [...kept, ...changed] : changed) {
    const width = Math.max(1, Math.round(after[index]! * scale));
    const id = ids[index]!;
    if (map.get(id) !== width) map.set(id, width);
  }
}

/** The width most columns share (a resize leaves the others where they were), or null when none repeats. */
function mostCommon(widths: readonly number[]): number | null {
  let best: number | null = null;
  let count = 1;
  for (const width of widths) {
    const n = widths.filter((other) => near(other, width)).length;
    if (n > count) {
      best = width;
      count = n;
    }
  }
  return best;
}

/** The shared widths a server editor took when it read the doc, by column; null when it took none. */
const taken = new WeakMap<LexicalEditor, ReadonlyMap<string, number> | null>();

/**
 * A server editor bound to `binding` takes a Sheet's shared widths into its table, as a browser's does, so an export
 * writes them, a version keeps them and a push or a restore compares the table with them.
 */
export function hydrateSheetWidths(editor: LexicalEditor, binding: Binding): void {
  taken.set(editor, null);
  if (!isSheetPage(readFrontmatter(binding.doc))) return;
  editor.update(() => {
    const table = $sheetTable();
    if (!table) return;
    const ids = $columnIds(binding, table);
    const widths = sharedWidths(sheetWidthsMap(binding.doc), ids);
    if (widths) taken.set(editor, new Map(ids.flatMap((id, index) => (id === null ? [] : [[id, widths[index]!] as const]))));
    table.setColWidths(widths ?? undefined);
  }, { discrete: true, skipTransforms: true });
}

/** After a server write: the widths it gave a Sheet's table (a pushed file's, a restored version's) become the shared ones. */
export function landSheetWidths(editor: LexicalEditor, binding: Binding): void {
  if (!isSheetPage(readFrontmatter(binding.doc))) return;
  const plan = editor.getEditorState().read(() => {
    const table = $sheetTable();
    return table ? { ids: $columnIds(binding, table), after: table.getColWidths() ?? null } : null;
  });
  if (!plan) return;
  const before = taken.get(editor) ?? null;
  const map = sheetWidthsMap(binding.doc);
  binding.doc.transact(() => {
    writeWidths(map, plan.ids, before, plan.after && plan.after.length === plan.ids.length ? plan.after : null);
    // A column the write removed takes its width with it.
    for (const id of before?.keys() ?? []) if (!plan.ids.includes(id) && map.has(id)) map.delete(id);
  });
}
