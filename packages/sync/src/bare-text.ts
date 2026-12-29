
// Bare text (T9.57 KEEP_AT_MERGE): text left in a block after the text node it was typed into was removed, by someone
// who never saw it. The patched binding shows it as a plain text node; published @lexical/yjs, the earlier build's,
// deletes it on read. So the server gives every bare run the map a fresh plain text node has, right before its first
// character, as one write; then both builds read it, and the old-form copy holds nothing the earlier build would change.
import { $createParagraphNode, $createTextNode, $getRoot } from 'lexical';
import { syncLexicalUpdateToYjs } from '@lexical/yjs';
import * as Y from 'yjs';
import { createConverterEditor } from './converter/index.ts';
import { bindingOf, provider } from './server-doc.ts';

/** The origin of the server's write that gives bare text its map. */
export const SERVER_BARE = 'server-bare-text';

let fresh: [string, unknown][] | null = null;

/** The entries the binding writes into the map of a new plain text node. */
export function freshTextMap(): [string, unknown][] {
  if (fresh) return fresh;
  const doc = new Y.Doc();
  const editor = createConverterEditor();
  const binding = bindingOf(editor, doc);
  const stop = editor.registerUpdateListener(({ prevEditorState, editorState, dirtyElements, dirtyLeaves, normalizedNodes, tags }) => {
    syncLexicalUpdateToYjs(binding, provider, prevEditorState, editorState, dirtyElements, dirtyLeaves, normalizedNodes, tags);
  });
  editor.update(() => {
    $getRoot().clear().append($createParagraphNode().append($createTextNode('x')));
  }, { discrete: true });
  stop();
  const root = doc.get('root', Y.XmlText);
  let entries: [string, unknown][] = [];
  const paragraph = root.toDelta().find((op: { insert: unknown }) => op.insert instanceof Y.XmlText)?.insert as Y.XmlText | undefined;
  const map = paragraph?.toDelta().find((op: { insert: unknown }) => op.insert instanceof Y.Map)?.insert as Y.Map<unknown> | undefined;
  if (map) entries = [...map.entries()];
  doc.destroy();
  if (!entries.some(([key, value]) => key === '__type' && value === 'text')) throw new Error('a fresh text node wrote no text map');
  fresh = entries;
  return entries;
}

/** A text node's map, the item text after it belongs to (a line break's map is not one). */
const ownsText = (item: Y.Item): boolean =>
  item.content instanceof Y.ContentType && item.content.type instanceof Y.Map && (item.content.type as Y.Map<unknown>).get('__type') !== 'linebreak';

/** The first character of each bare run directly in `block` (a changed block is looked at on its own). */
function bareRuns(block: Y.XmlText, into: Y.Item[]): void {
  let owner = false;
  for (let item = block._start; item; item = item.right) {
    if (item.deleted || !item.countable) continue;
    if (item.content instanceof Y.ContentString) {
      if (!owner) into.push(item);
      owner = true;
    } else {
      owner = ownsText(item);
    }
  }
}

/** Whether a block holds bare text, read without writing. */
export function holdsBare(block: Y.XmlText): boolean {
  const runs: Y.Item[] = [];
  bareRuns(block, runs);
  return runs.length > 0;
}

/**
 * Gives every bare run under `blocks` (live ones) the map of a fresh text node, in one transaction under SERVER_BARE.
 * Returns how many it gave one.
 */
export function adoptBareText(doc: Y.Doc, blocks: Iterable<Y.XmlText>): number {
  const runs: Y.Item[] = [];
  for (const block of blocks) {
    if (block.doc !== doc || (block._item && block._item.deleted)) continue;
    bareRuns(block, runs);
  }
  if (runs.length === 0) return 0;
  const entries = freshTextMap();
  doc.transact((transaction) => {
    for (const first of runs) {
      const parent = first.parent as Y.XmlText;
      const left = first.left;
      const map = new Y.Map<unknown>(entries);
      new Y.Item(Y.createID(doc.clientID, Y.getState(doc.store, doc.clientID)), left, left && left.lastId, first, first.id, parent, null, new Y.ContentType(map)).integrate(transaction, 0);
      const marked = parent as unknown as { _searchMarker: unknown[] | null };
      if (marked._searchMarker) marked._searchMarker.length = 0;
    }
  }, SERVER_BARE);
  return runs.length;
}
