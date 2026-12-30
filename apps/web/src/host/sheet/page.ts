// A Sheet (docs/design/sheet-page.md) is an ordinary note whose frontmatter says `page: sheet`. Bound once per
// binding beside the local layout: it follows the frontmatter, marks the pane for sheet.css, shares the Sheet table's
// column widths, paints its column titles, and puts back words a peer's column move would have dropped.
import type { Binding } from '@lexical/yjs';
import type { LexicalEditor } from 'lexical';
import { isSheetPage, observeFrontmatter, readFrontmatter } from '@moss-multi/core/frontmatter';
import { EDITOR_PANE_ATTR, PAGE_ATTR } from '@moss-multi/protocol/dom-contract';
import { bindColumnForwarding } from './forward.ts';
import { registerSheetPaint } from './paint.ts';
import { $sheetTable, markSheetEditor } from './table.ts';
import { registerSheetWidths, SHEET_REFRESH_TAG } from './widths.ts';
// Every Sheet spacing, column-title and divider value is a custom property at the top of this file.
import './sheet.css';

export function bindSheet(editor: LexicalEditor, binding: Binding): () => void {
  let sheet = isSheetPage(readFrontmatter(binding.doc));
  const isSheet = () => sheet;
  let pane: Element | null = null;
  const mark = () => {
    markSheetEditor(editor, sheet);
    const next = editor.getRootElement()?.closest(`[${EDITOR_PANE_ATTR}]`) ?? null;
    if (pane && pane !== next) pane.removeAttribute(PAGE_ATTR);
    pane = next;
    if (sheet) pane?.setAttribute(PAGE_ATTR, 'sheet');
    else pane?.removeAttribute(PAGE_ATTR);
  };
  const stopWidths = registerSheetWidths(editor, isSheet);
  const painter = registerSheetPaint(editor, isSheet);
  const stopRoot = editor.registerRootListener(() => {
    mark();
    painter.paint();
  });
  const stopFrontmatter = observeFrontmatter(binding.doc, (data) => {
    const next = isSheetPage(data);
    if (next === sheet) return;
    sheet = next;
    mark();
    painter.paint();
    // Before the editor has a DOM, the widths listener refreshes the table on its first update instead.
    if (editor.getRootElement() !== null) editor.update(() => $sheetTable()?.markDirty(), { tag: SHEET_REFRESH_TAG });
  });
  const stopForwarding = bindColumnForwarding(editor, binding);
  return () => {
    stopFrontmatter();
    stopRoot();
    stopForwarding();
    painter.stop();
    stopWidths();
    markSheetEditor(editor, false);
    pane?.removeAttribute(PAGE_ATTR);
    pane = null;
  };
}
