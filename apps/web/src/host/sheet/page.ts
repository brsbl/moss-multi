// A Sheet (docs/design/sheet-page.md) is an ordinary note whose frontmatter says `page: sheet`. Bound once per
// binding beside the local layout: it follows the frontmatter, shares the Sheet table's column widths, and while the
// person's Sheet experiment is on marks the pane for sheet.css, paints its column titles and takes pictures one per
// cell. With the experiment off the note shows as an ordinary note with a table, and its widths are still shared.
import type { Binding } from '@lexical/yjs';
import type { LexicalEditor } from 'lexical';
import { isSheetPage, observeFrontmatter, readFrontmatter } from '@moss-multi/core/frontmatter';
import { EDITOR_PANE_ATTR, PAGE_ATTR } from '@moss-multi/protocol/dom-contract';
import { experiments } from '../experiments.ts';
import { registerSheetPaint } from './paint.ts';
import { markSheetEditor } from './table.ts';
import { registerSheetWidths } from './widths.ts';
// Every Sheet spacing, column-title and divider value is a custom property at the top of this file.
import './sheet.css';

export const SHEET_EXPERIMENT = 'sheet-page';

export function bindSheet(editor: LexicalEditor, binding: Binding): () => void {
  let page = isSheetPage(readFrontmatter(binding.doc));
  const isPage = () => page;
  const shown = () => page && experiments.on(SHEET_EXPERIMENT);
  let sheet = shown();
  let pane: Element | null = null;
  const mark = () => {
    markSheetEditor(editor, sheet);
    const next = editor.getRootElement()?.closest(`[${EDITOR_PANE_ATTR}]`) ?? null;
    if (pane && pane !== next) pane.removeAttribute(PAGE_ATTR);
    pane = next;
    if (sheet) pane?.setAttribute(PAGE_ATTR, 'sheet');
    else pane?.removeAttribute(PAGE_ATTR);
  };
  const widths = registerSheetWidths(editor, binding, isPage);
  const painter = registerSheetPaint(editor, () => sheet);
  const follow = () => {
    const next = shown();
    if (next === sheet) return;
    sheet = next;
    mark();
    painter.paint();
    widths.refresh();
  };
  const stopRoot = editor.registerRootListener(() => {
    mark();
    painter.paint();
  });
  const stopFrontmatter = observeFrontmatter(binding.doc, (data) => {
    const next = isSheetPage(data);
    if (next === page) return;
    page = next;
    if (shown() === sheet) widths.refresh();
    else follow();
  });
  const stopExperiment = experiments.subscribe(follow);
  return () => {
    stopExperiment();
    stopFrontmatter();
    stopRoot();
    painter.stop();
    widths.stop();
    markSheetEditor(editor, false);
    pane?.removeAttribute(PAGE_ATTR);
    pane = null;
  };
}
