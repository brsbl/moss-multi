// A file's server form, with nothing stored: what a note created from the file would export. The notes sync reads it
// to merge a file save line by line and to check a passage write-back before it writes a file (POST /api/convert).
import * as Y from 'yjs';
import { STRUCT_CAP } from '@moss-multi/protocol/limits';
import { FRONTMATTER_EXPANSION_ERROR, splitFrontmatter } from '@moss-desktop/common/markdown-layers';
import { exportDocMarkdown, importBody } from './server-doc.ts';
import { liftTitleLine } from './title-line.ts';

/** The markdown a note created from markdown would export; titleLine: a leading "# Title" line names it. */
export function convertNote(markdown: string, titleLine: boolean): string {
  const body = titleLine ? liftTitleLine(markdown).markdown : markdown;
  const parts = splitFrontmatter(body);
  if (parts.error === FRONTMATTER_EXPANSION_ERROR) throw new Error(FRONTMATTER_EXPANSION_ERROR);
  const fenced = parts.hasFrontmatter && !parts.error;
  const live = new Y.Doc();
  try {
    // The structure guard a create has: a dense file never builds a note past it in memory.
    importBody(live, fenced ? parts.body : body, undefined, fenced ? body.slice(0, body.length - parts.body.length) : undefined, undefined, STRUCT_CAP);
    return exportDocMarkdown(live);
  } finally {
    live.destroy();
  }
}
