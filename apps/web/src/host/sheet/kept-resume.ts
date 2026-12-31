// Add them: the photos a page that went away left uploading to a Sheet's table go on by the fill's rules (fill.ts), from the
// next empty cell after the last one that landed; with none landed, from the cell the batch held; with its board gone,
// at the note's end. Only once she can write in the note: live, synced, editable, its unsent words restored.
import { $dfs } from '@lexical/utils';
import { $getNodeByKey, type LexicalEditor, type LexicalNode } from 'lexical';
import { imagesApi } from '@moss-desktop/renderer/api/electron';
import { $createImageNode, $isImageNode } from '@moss-desktop/renderer/editor/nodes/ImageNode';
import { $createVideoNode, $isVideoNode } from '@moss-desktop/renderer/editor/nodes/VideoNode';
import { BODY_BINDING_ATTR, EDIT_MODE_ATTR, EDITOR_PANE_ATTR } from '@moss-multi/protocol/dom-contract';
import { heldSessionOf, subscribeDocOwners } from '../collab/doc-session.ts';
import { liveEditorOf, subscribeLiveEditors } from '../history/restore-passage.ts';
import { pastedFileInput } from '../media/uploads.ts';
import { holdSheetFill, refusedForGood, tableIdentity } from './fill.ts';
import { isVideo, photos, unsavedHere, type KeptPhoto, type Photos } from './kept-photos.ts';
import { $bodyCells, $sheetTables, readIn } from './table.ts';

/** The tab's photos; the note's editor once she can write in it, else null; an upload. */
const tab = {
  photos: photos as Photos,
  async ready(doc: string): Promise<LexicalEditor | null> {
    const [editor, session] = [liveEditorOf(doc), heldSessionOf(doc)];
    const root = editor?.getRootElement();
    const state = session?.state;
    if (!editor?.isEditable() || root?.getAttribute(BODY_BINDING_ATTR) !== 'live' || !state?.synced || !state.canWrite || state.writePaused) return null;
    if (root.closest('[' + EDITOR_PANE_ATTR + ']')?.getAttribute(EDIT_MODE_ATTR) === 'suggest') return null;
    await session!.restored;
    return liveEditorOf(doc) === editor ? editor : null;
  },
  upload: async (file: File, doc: string, signal: AbortSignal): Promise<string> =>
    (await imagesApi.save.invoke(pastedFileInput(file, file.name, doc, signal))).relativePath,
};
export type KeptDeps = typeof tab;

/** The media the note names, by path, each with the key of the last node naming it. */
const mediaIn = (editor: LexicalEditor): Map<string, string> => readIn(editor, () =>
  new Map($dfs().flatMap(({ node }) => ($isImageNode(node) || $isVideoNode(node) ? [[node.getSrc(), node.getKey()] as const] : []))));

/** Her note's left photos, those it names saved as landed first; null while another tab owns them or it isn't ready. */
async function leftIn(doc: string, deps: KeptDeps): Promise<{ editor: LexicalEditor; rows: KeptPhoto[] } | null> {
  const editor = await deps.ready(doc);
  const rows = editor && (await deps.photos.left(doc, new Set(mediaIn(editor).keys())));
  return editor && rows ? { editor, rows } : null;
}

/** The photos of `doc` the card offers: undefined until she can write in the note, null while another tab owns them. */
export async function keptToOffer(doc: string, deps = tab): Promise<KeptPhoto[] | null | undefined> {
  const editor = await deps.ready(doc);
  if (!editor) return undefined;
  return (await deps.photos.left(doc, new Set(mediaIn(editor).keys())))?.filter((row) => !row.landed) ?? null;
}

/**
 * The card's words: those she can add (`offered`), then those neither kept nor uploaded (`lost`), named so they never
 * just go. On a phone she adds them again from her photo library.
 */
export function keptWords(offered: number, lost: number, phone: boolean): string {
  const photosOf = (n: number) => (n === 1 ? '1 photo' : n + ' photos');
  const here = phone ? 'phone' : 'computer';
  const again = phone ? ' again from your library.' : ' again.';
  const first = offered ? photosOf(offered) + ' didn’t finish uploading.' : '';
  if (!lost) return first;
  const were = lost === 1 ? 'wasn’t' : 'weren’t';
  const second = offered
    ? lost + ' more ' + were + ' saved on this ' + here + '. Add ' + (lost === 1 ? 'that one' : 'those') + again
    : photosOf(lost) + ' ' + were + ' saved on this ' + here + '. Add ' + (lost === 1 ? 'it' : 'them') + again;
  return first ? first + ' ' + second : second;
}

/** Calls `listener` when the note may have become ready: its session's state, its editor, its body's binding, its
 * pane's mode. */
export function onReadiness(doc: string, listener: () => void): () => void {
  let [unsubscribe, was] = [() => {}, ''];
  const follow = () => {
    unsubscribe();
    unsubscribe = heldSessionOf(doc)?.subscribe(({ synced, canWrite, writePaused }) => {
      if (was !== (was = [synced, canWrite, writePaused].join())) listener();
    }) ?? (() => {});
    listener();
  };
  const observer = new MutationObserver(listener);
  observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: [BODY_BINDING_ATTR, EDIT_MODE_ATTR, 'contenteditable'] });
  const stops = [subscribeDocOwners(follow), subscribeLiveEditors(listener)];
  follow();
  return () => {
    unsubscribe();
    for (const stop of stops) stop();
    observer.disconnect();
  };
}

/** Where a batch goes on: after the last one that landed, if still on its board; else the cell it held there; else
 * (null) the note's end. */
const anchorOf = (editor: LexicalEditor, rows: KeptPhoto[]) => {
  const media = mediaIn(editor);
  return readIn(editor, () => {
    const table = $sheetTables().find((sheet) => rows[0]!.table && tableIdentity(editor, sheet.getKey()) === rows[0]!.table);
    const cells = table ? $bodyCells(table) : [];
    const last = rows.filter((row) => row.landed && row.path && media.has(row.path)).at(-1);
    const node = last && $getNodeByKey(media.get(last.path!)!);
    if (node && cells.some((cell) => cell.isParentOf(node))) return { key: node.getKey(), resume: 'after' as const };
    return { key: (cells[rows[0]!.cell] ?? cells.at(-1))?.getKey() ?? null, resume: 'at' as const };
  });
};

/** Add them: fills each left batch in turn, owning the note. The first failure that isn't the server's refusal for
 * good, or her leaving, stops them all: what is left stays offered. */
export async function addKept(doc: string, deps = tab): Promise<void> {
  const release = await deps.photos.claim(doc);
  try {
    const left = release && (await leftIn(doc, deps));
    if (!left) return;
    const batches = new Map<string, KeptPhoto[]>();
    for (const row of left.rows.sort((a, b) => a.at - b.at || a.order - b.order)) batches.set(row.batch, [...(batches.get(row.batch) ?? []), row]);
    for (const rows of batches.values()) {
      // One neither kept nor uploaded can't be added from here: the card names it until she lets it go.
      const rest = rows.filter((row) => !row.landed && !unsavedHere(row));
      if (!rest.length) continue;
      const resumed = (await deps.ready(doc)) === left.editor ? await deps.photos.resume(doc, rows) : null;
      if (!resumed) break;
      const anchor = anchorOf(left.editor, rows);
      const fill = holdSheetFill(left.editor, anchor.key, { resume: anchor.resume, noteId: doc, photos: deps.photos })!;
      fill.adopt(resumed.batch, rest.map((row) => row.order));
      let stopped = false;
      for (const row of rest) {
        try {
          const file = row.path ? null : await resumed.file(row);
          if (!row.path && !file) throw new Error('not kept');
          const path = row.path ?? (await deps.upload(file!, doc, fill.signal));
          fill.place(() => (isVideo(row.name, row.type) ? $createVideoNode(path, row.name) : $createImageNode(path, row.name)) as LexicalNode, path);
        } catch (error) {
          if (!fill.signal.aborted) fill.fail(row.name, error);
          stopped = fill.signal.aborted || !refusedForGood(error);
        }
        if ((stopped ||= fill.signal.aborted)) break;
      }
      await fill.release();
      if (stopped) break;
    }
  } finally {
    release?.();
  }
}
