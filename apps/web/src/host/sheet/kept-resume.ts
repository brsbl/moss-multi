// Add them: the photos a page that went away left uploading to a Sheet's table go on, from the next empty cell after the
// last one that landed, by the fill's rules (fill.ts); with none landed, from the cell the batch held; with its table
// gone, at the note's end. One already in the note (it landed before its row was cleared) is not added again, and one
// tab at a time takes a batch (kept-photos.ts).
import { $dfs } from '@lexical/utils';
import type { LexicalEditor, LexicalNode } from 'lexical';
import { imagesApi } from '@moss-desktop/renderer/api/electron';
import { $createImageNode, $isImageNode } from '@moss-desktop/renderer/editor/nodes/ImageNode';
import { $createVideoNode, $isVideoNode } from '@moss-desktop/renderer/editor/nodes/VideoNode';
import { deviceReady } from '../collab/unsent/device.ts';
import { liveEditorOf } from '../history/restore-passage.ts';
import { pastedFileInput } from '../media/uploads.ts';
import { holdSheetFill } from './fill.ts';
import { batchLock, keptBatch, leftBatches, photoStore, stillToLand, type KeptPhoto } from './kept-photos.ts';
import { $bodyCells, $sheetTables, readIn } from './table.ts';

/** The media the note names, by path, each with the key of the last node naming it. */
const mediaIn = (editor: LexicalEditor): Map<string, string> => readIn(editor, () => {
  const found = new Map<string, string>();
  for (const { node } of $dfs()) if ($isImageNode(node) || $isVideoNode(node)) found.set(node.getSrc(), node.getKey());
  return found;
});

/** How many photos of `doc` the card offers: none until its pane's editor is live. */
export async function keptToOffer(doc: string): Promise<number> {
  const editor = liveEditorOf(doc);
  return editor ? stillToLand(await leftBatches(doc), new Set(mediaIn(editor).keys())).length : 0;
}

const make = (row: KeptPhoto, path: string) => (): LexicalNode =>
  (row.type.startsWith('video/') ? $createVideoNode(path, row.name) : $createImageNode(path, row.name));

/** Takes the note's left batches and fills each in turn; false when another tab took them, or nothing is left. */
export async function addKept(doc: string): Promise<boolean> {
  const [device, store, editor] = [await deviceReady(), await photoStore(), liveEditorOf(doc)];
  if (!device || !store || !editor) return false;
  // Taken under one lock, each batch's own held from then: a second tab finds them held, and offers none.
  const taken = await device.locks.exclusive('moss-multi:photos:take', async () =>
    Promise.all((await leftBatches(doc)).map(async (rows) => ({ rows, release: await device.locks.hold(batchLock(rows[0]!.batch)) }))));
  for (const { rows, release } of taken) {
    const media = mediaIn(editor);
    const rest = stillToLand([rows], new Set(media.keys()));
    for (const row of rows) if (!rest.includes(row)) Object.assign(row, { landed: true, sealed: null });
    const batch = keptBatch(store, rows, release);
    if (rest.length === 0) {
      batch.end();
      continue;
    }
    // The last one that landed, where it is now; else the cell the batch held.
    const lastLanded = rows.filter((row) => row.landed && row.path && media.has(row.path)).at(-1);
    const after = lastLanded ? media.get(lastLanded.path!)! : null;
    const at = readIn(editor, () => {
      const table = $sheetTables()[rows[0]!.table];
      return table ? ($bodyCells(table)[rows[0]!.cell] ?? $bodyCells(table).at(-1))?.getKey() ?? null : null;
    });
    const fill = holdSheetFill(editor, after ?? at, { resume: after ? 'after' : 'at', noteId: doc })!;
    fill.adopt(batch, rest.map((row) => row.order));
    for (const row of rest) {
      if (fill.signal.aborted) break;
      try {
        let path = row.path;
        if (!path) {
          const file = new File([new Uint8Array(await device.open(row.sealed!))], row.name, { type: row.type });
          path = (await imagesApi.save.invoke(pastedFileInput(file, row.name, doc, fill.signal))).relativePath;
        }
        fill.place(make(row, path), path);
      } catch (error) {
        if (fill.signal.aborted) break;
        fill.fail(row.name, error);
      }
    }
    fill.release();
  }
  return taken.length > 0;
}
