// Typing at a note's text limit is refused in the window, as a paste past it already is (T9.58d, ruling 10): the
// key never reaches the server, which would refuse it and bind the whole note afresh. The count is the DocDO's
// (A§5.1 Limits): the characters of the body and of the payload docs it names. Probe grade: the text limit only.
import { TEXT_CHAR_CAP } from '@moss-multi/protocol/limits';
import { DOC_LIMIT_NOTICE } from '@moss-multi/protocol/sync';
import { payloadSize, TextCount } from '@moss-multi/sync/note-size';
import { namedPayloadIds, payloadDocsFor } from '@moss-multi/sync/payload-docs';
import { $getSelection, type LexicalEditor } from 'lexical';
import type * as Y from 'yjs';
import { refuseInput } from '../refusal.ts';

const counts = new WeakMap<Y.Doc, { text: TextCount; payloads: number; at: number; room: number }>();

/**
 * The characters the note can still take under its text limit. The body's count is kept exact as it is written; the
 * named payload docs' is read again at most every 2 s while the note is far from its limit, and on every call near it.
 */
export function textRoom(doc: Y.Doc): number {
  let count = counts.get(doc);
  if (!count) {
    const text = new TextCount(doc);
    count = { text, payloads: 0, at: 0, room: 0 };
    counts.set(doc, count);
    doc.on('destroy', () => text.dispose());
  }
  const now = Date.now();
  if (count.at === 0 || count.room < 10_000 || now - count.at > 2_000) {
    let chars = 0;
    const docs = payloadDocsFor(doc);
    for (const id of namedPayloadIds(doc)) {
      const payload = docs.get(id);
      if (payload) chars += payloadSize(payload).chars;
    }
    count.payloads = chars;
    count.at = now;
  }
  count.room = TEXT_CHAR_CAP - count.text.chars - count.payloads;
  return count.room;
}

/** Refuses typed or pasted text the note `body()` has no room for, with the notice a refused paste shows; returns the release. */
export function guardTextLimit(editor: LexicalEditor, body: () => Y.Doc | null): () => void {
  const view = editor.getRootElement()?.ownerDocument.defaultView ?? window;
  const refuse = (event: Event, adds: number): void => {
    const root = editor.getRootElement();
    const doc = body();
    if (!root || !doc || adds <= 0 || !editor.isEditable() || !(event.target instanceof Node) || !root.contains(event.target)) return;
    const replaced = editor.getEditorState().read(() => $getSelection()?.getTextContent().length ?? 0);
    if (adds - replaced <= textRoom(doc)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    refuseInput(DOC_LIMIT_NOTICE.text);
  };
  const onBeforeInput = (event: InputEvent): void => {
    const type = event.inputType;
    if (!type.startsWith('insert') || type === 'insertCompositionText' || type === 'insertFromPaste') return;
    refuse(event, (event.data ?? event.dataTransfer?.getData('text/plain') ?? '').length);
  };
  const onPaste = (event: ClipboardEvent): void => {
    const text = event.clipboardData?.getData('text/plain') ?? '';
    // A large paste is admitted or refused whole by its own check (large-paste.ts), with the same notice; these are
    // Moss's thresholds for one (MarkdownEditor's shouldChunkMarkdownPaste), copied for the probe.
    if (text.length >= 40_000 || text.split('\n').length >= 800) return;
    refuse(event, text.length);
  };
  view.addEventListener('beforeinput', onBeforeInput, true);
  view.addEventListener('paste', onPaste, true);
  return () => {
    view.removeEventListener('beforeinput', onBeforeInput, true);
    view.removeEventListener('paste', onPaste, true);
  };
}
