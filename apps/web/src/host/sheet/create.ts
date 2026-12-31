// "+ Note"'s Sheet (docs/design/sheet-page.md): an ordinary note made from markdown, frontmatter `page: sheet` and a
// three-column table with empty column titles and one empty row, which old clients and plain Markdown read as is, with
// an empty line above the table for an intro.
import { getBridge } from '../bridge/index.ts';

export type NoteKind = 'note' | 'sheet';

export const SHEET_MARKDOWN = ['---', 'page: sheet', '---', '|  |  |  |', '| --- | --- | --- |', '|  |  |  |', ''].join('\n');

/** App's create seam for a Sheet: moss's `notes.create`, with the Sheet's markdown. */
export async function createSheetRecord(folderPath: string) {
  const bridge = getBridge();
  if (!bridge) throw new Error('The web bridge is not ready');
  return bridge.notes.create('Untitled', folderPath, { markdown: SHEET_MARKDOWN, intro: true });
}
