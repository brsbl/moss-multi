// T9.63 (ruling 10; prototype on a throwaway branch, never merged): an edit the note has no room for is refused in the
// window, with the sentence the server's refusal shows, before it reaches Yjs: no write is refused at the server for
// it, the note never closes for it, and the caret, the scroll and the keys that fit are untouched.
//
// The count is the DocDO's (A§5.1 Limits, `doc-do.ts` #size and #limitMet): the characters of the body's text runs and
// of the payloads it names, and the structs of the note's doc and of those payloads. Text is exact: an edit's change to
// the characters is read from the Lexical update itself (each text node's length before and after), which is what the
// binding writes as Yjs text. Structure is a bound: what an edit adds in structs is known only once Yjs has applied it,
// so the window refuses only an edit that certainly adds one to a note already at the cap (`never`, the form that never
// refuses before the server would), or, in the `bound` form (the owner's: it refuses up to a few structs early), an
// edit whose upper bound passes the cap.
import type { Binding } from '@lexical/yjs';
import { STRUCT_CAP, TEXT_CHAR_CAP } from '@moss-multi/protocol/limits';
import { DOC_LIMIT_NOTICE, type DocLimit } from '@moss-multi/protocol/sync';
import { payloadSize, structCount, TextCount } from '@moss-multi/sync/note-size';
import { namedPayloadIds, payloadDocsFor } from '@moss-multi/sync/payload-docs';
import { DIRTY_TRACKER_DERIVED_TAGS } from '@moss-desktop/renderer/editor/utils/editorUpdateTags';
import {
  $getNodeByKey, $getSelection, $isRangeSelection, $isTextNode, COLLABORATION_TAG, ElementNode, SKIP_COLLAB_TAG, TextNode,
  type EditorState, type LexicalEditor, type LexicalNode,
} from 'lexical';
import type * as Y from 'yjs';
import { refuseInput } from '../refusal.ts';
import { isSessionDoc } from './doc-session.ts';
import { isLanding } from './landing.ts';

/** Which structure check runs: `never` (no owner needed), `bound` (the owner's), or `off` (the probe's base). */
type Form = 'never' | 'bound' | 'off';
interface Probe { gate?: Form; log?: string[] }
const probe = (): Probe => ((globalThis as unknown as { __t963?: Probe }).__t963 ??= {});
const form = (): Form => probe().gate ?? 'never';
const note = (line: string): void => {
  const log = (probe().log ??= []);
  if (log.length < 400) log.push(`${Math.round(performance.now())} ${line}`);
};

/** The struct bound of the `bound` form, per thing an edit makes (measured in the probe's log, not derived). */
const BOUND = { text: 5, element: 8, cut: 2 } as const;

interface Count { text: TextCount; payloads: { chars: number; structs: number }; at: number; tight: boolean }
const counts = new WeakMap<Y.Doc, Count>();

/** The note's characters and structs as the DocDO counts them; the named payloads' read again near a limit. */
export function heldCount(doc: Y.Doc): { chars: number; structs: number } {
  let count = counts.get(doc);
  if (!count) {
    const text = new TextCount(doc);
    count = { text, payloads: { chars: 0, structs: 0 }, at: 0, tight: true };
    counts.set(doc, count);
    doc.on('destroy', () => text.dispose());
  }
  const now = Date.now();
  if (count.tight || now - count.at > 2_000) {
    const payloads = { chars: 0, structs: 0 };
    const docs = payloadDocsFor(doc);
    for (const id of namedPayloadIds(doc)) {
      const payload = docs.get(id);
      if (!payload) continue;
      const size = payloadSize(payload);
      payloads.chars += size.chars;
      payloads.structs += size.structs;
    }
    count.payloads = payloads;
    count.at = now;
  }
  const held = { chars: count.text.chars + count.payloads.chars, structs: structCount(doc) + count.payloads.structs };
  count.tight = TEXT_CHAR_CAP - held.chars < 20_000 || STRUCT_CAP - held.structs < 4_000;
  return held;
}

/** What an edit does to the note, read from it before it reaches Yjs. */
export interface Change {
  /** Characters added less characters removed, exactly as the binding writes them. */
  chars: number;
  /** It certainly makes a struct the note lacks (text inserted, a node made). */
  inserts: boolean;
  /** It removes something (text or a node): Yjs may then merge structs, so its growth has no lower bound above 0. */
  removes: boolean;
  /** An upper bound on the structs it adds (the `bound` form). */
  bound: number;
}

/** The limit `change` would pass in a note holding `held`, or null; null too for a change of only removals. */
export function limitOf(held: { chars: number; structs: number }, change: Change, which: Form = form()): Exclude<DocLimit, 'state'> | null {
  // The DocDO: refused when the text grows past the cap (#limitMet), exact here.
  if (change.chars > 0 && held.chars + change.chars > TEXT_CHAR_CAP) return 'text';
  if (which === 'off') return null;
  if (which === 'bound') return change.inserts && held.structs + change.bound > STRUCT_CAP ? 'structure' : null;
  // `never`: a write that adds at least one struct and removes nothing passes the cap whenever the note is at it.
  return change.inserts && !change.removes && held.structs + 1 > STRUCT_CAP ? 'structure' : null;
}

const textOf = (node: LexicalNode | undefined): string | null => (node instanceof TextNode ? node.__text : null);

/** The change a Lexical update makes, from the nodes it marked dirty (removed subtrees walked in the state before). */
export function changeOf(prev: EditorState, next: EditorState, dirtyLeaves: Set<string>, dirtyElements: Map<string, boolean>): Change {
  const before = prev._nodeMap;
  const after = next._nodeMap;
  const change: Change = { chars: 0, inserts: false, removes: false, bound: 0 };
  const seen = new Set<string>();
  const leaf = (key: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    const was = textOf(before.get(key));
    const now = after.has(key) ? textOf(after.get(key)) : null;
    if (was === now) return;
    if (now !== null && was === null) {
      change.chars += now.length;
      if (now.length) change.inserts = true;
      change.bound += BOUND.text;
      return;
    }
    if (now === null && was !== null) {
      change.chars -= was.length;
      if (was.length) change.removes = true;
      return;
    }
    const a = was!;
    const b = now!;
    let head = 0;
    while (head < a.length && head < b.length && a.charCodeAt(head) === b.charCodeAt(head)) head += 1;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a.charCodeAt(a.length - 1 - tail) === b.charCodeAt(b.length - 1 - tail)) tail += 1;
    const removed = a.length - head - tail;
    const added = b.length - head - tail;
    change.chars += added - removed;
    if (added > 0) {
      change.inserts = true;
      change.bound += BOUND.text;
    }
    if (removed > 0) {
      change.removes = true;
      change.bound += BOUND.cut;
    }
  };
  // Everything under a removed element that is not in the note after it: its text is removed too.
  const gone = (key: string): void => {
    const node = before.get(key);
    if (!node || after.has(key)) return;
    if (node instanceof ElementNode) {
      change.removes = true;
      for (let child = node.__first; child; child = before.get(child)?.__next ?? null) gone(child);
    } else {
      leaf(key);
    }
  };
  for (const key of dirtyLeaves) {
    if (!before.has(key) && after.has(key) && !(after.get(key) instanceof TextNode)) {
      change.inserts = true;
      change.bound += BOUND.element;
    }
    leaf(key);
  }
  for (const key of dirtyElements.keys()) {
    if (!before.has(key) && after.has(key)) {
      change.inserts = true;
      change.bound += BOUND.element;
    } else if (before.has(key) && !after.has(key)) {
      gone(key);
    }
  }
  return change;
}

export interface Update {
  prevEditorState: EditorState;
  editorState: EditorState;
  dirtyLeaves: Set<string>;
  dirtyElements: Map<string, boolean>;
  tags: Set<string>;
}

export interface LimitGate {
  /** True when the update is refused: it must not reach Yjs (the gate has already set the editor back). */
  refuses(update: Update): boolean;
  dispose(): void;
}

const gates = new Map<HTMLElement, { editor: LexicalEditor; doc: Y.Doc }>();
let listening = false;
/**
 * Keys refused since the last key that landed, a caret move or a click. A Backspace typed within PHANTOM_MS of them is
 * taken as aimed at them: it removes one of them (nothing), never the saved character before the caret.
 */
let phantoms = 0;
/** When the last key was refused or a Backspace was taken for one. */
let phantomAt = 0;
/**
 * How long after a refused key a Backspace is still taken as aimed at it: keys typed in one run, before the notice could
 * be read. A Backspace pressed later is aimed at what the screen shows, and deletes as usual (a judgment, not measured).
 */
const PHANTOM_MS = 600;
const clearPhantoms = (): void => {
  phantoms = 0;
};
/** Whether a Backspace now is aimed at a refused key; spends one if so. */
function takePhantom(event: Event): boolean {
  if (phantoms === 0 || probe().gate === 'off') return false;
  if (performance.now() - phantomAt > PHANTOM_MS || !collapsedIn(event.target)) {
    phantoms = 0;
    return false;
  }
  phantoms -= 1;
  phantomAt = performance.now();
  event.preventDefault();
  event.stopImmediatePropagation();
  note(`backspace-on-refused ${phantoms} left`);
  return true;
}
/** Whether `target` is in a gated editor whose selection is collapsed. */
function collapsedIn(target: EventTarget | null): boolean {
  if (!(target instanceof Node)) return false;
  for (const [root, { editor }] of gates) {
    if (!root.contains(target)) continue;
    return editor.getEditorState().read(() => {
      const selection = $getSelection();
      return $isRangeSelection(selection) && selection.isCollapsed();
    });
  }
  return false;
}
const onKeyDown = (event: KeyboardEvent): void => {
  // Lexical deletes on the Backspace keydown itself: a Backspace aimed at a refused key is taken here, before it.
  if (event.key === 'Backspace' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    takePhantom(event);
    return;
  }
  if (event.key === 'Backspace' || event.isComposing || (event.key.length === 1 && !event.ctrlKey && !event.metaKey)) return;
  if (event.key === 'Enter' || event.key === 'Shift' || event.key === 'Alt' || event.key === 'Control' || event.key === 'Meta') return;
  phantoms = 0;
};

/** A key, Enter or text from an input method's end, refused before Lexical applies it: the cheap path for typing. */
function onBeforeInput(event: InputEvent): void {
  const type = event.inputType;
  if (type === 'deleteContentBackward') {
    takePhantom(event);
    return;
  }
  if (type !== 'insertText' && type !== 'insertParagraph' && type !== 'insertLineBreak' && type !== 'insertReplacementText') return;
  if (!(event.target instanceof Node)) return;
  for (const [root, { editor, doc }] of gates) {
    if (!root.contains(event.target)) continue;
    if (!editor.isEditable() || !isSessionDoc(doc) || probe().gate === 'off') return;
    const collapsed = editor.getEditorState().read(() => {
      const selection = $getSelection();
      return $isRangeSelection(selection) && selection.isCollapsed();
    });
    // A replaced selection is measured exactly by the update gate after Lexical applies it.
    if (!collapsed) return;
    const data = type === 'insertText' || type === 'insertReplacementText' ? (event.data ?? event.dataTransfer?.getData('text/plain') ?? '') : '';
    const change: Change = { chars: data.length, inserts: true, removes: false, bound: type === 'insertText' ? BOUND.text : BOUND.element + BOUND.cut };
    const held = heldCount(doc);
    const limit = limitOf(held, change);
    if (!limit) {
      phantoms = 0;
      return;
    }
    if (!event.isComposing) {
      phantoms += 1;
      phantomAt = performance.now();
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    note(`refused-key ${type} ${data.length} ${limit} chars=${held.chars} structs=${held.structs}`);
    refuseInput(DOC_LIMIT_NOTICE[limit]);
    return;
  }
}

/** The gate for `editor` bound to `binding` (the vendored plugin's `limits` seam). */
export function bindLimitGate(editor: LexicalEditor, binding: Binding): LimitGate {
  const doc = binding.doc;
  // The probe's reading of the count (throwaway).
  (probe() as Probe & { held?: () => { chars: number; structs: number } }).held = () => heldCount(doc);
  let root: HTMLElement | null = null;
  /** The text node an input method composes into, as it was when the composition started. */
  let composing: { key: string; text: string; offset: number } | null = null;
  const onCompositionStart = () => {
    composing = editor.getEditorState().read(() => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection) || !selection.isCollapsed()) return null;
      const node = selection.anchor.getNode();
      return $isTextNode(node) ? { key: node.getKey(), text: node.getTextContent(), offset: selection.anchor.offset } : null;
    });
  };
  const onCompositionEnd = () => {
    setTimeout(() => {
      composing = null;
    }, 0);
  };
  const stopRoot = editor.registerRootListener((next, previous) => {
    previous?.removeEventListener('compositionstart', onCompositionStart, true);
    previous?.removeEventListener('compositionend', onCompositionEnd, true);
    if (root) gates.delete(root);
    root = next;
    if (root) {
      gates.set(root, { editor, doc });
      root.addEventListener('compositionstart', onCompositionStart, true);
      root.addEventListener('compositionend', onCompositionEnd, true);
    }
  });
  if (!listening) {
    listening = true;
    window.addEventListener('beforeinput', onBeforeInput, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('pointerdown', clearPhantoms, true);
  }
  // The probe's record of what each local write actually added (Yjs merges after `afterTransaction`).
  let start = 0;
  const begin = (transaction: Y.Transaction) => {
    if (transaction.origin === binding) start = structCount(doc);
  };
  const end = (transaction: Y.Transaction) => {
    if (transaction.origin === binding && STRUCT_CAP - start < 4_000) note(`grew ${structCount(doc) - start} at ${start}`);
  };
  doc.on('beforeTransaction', begin);
  doc.on('afterTransaction', end);
  /** Set back to this state; every local update until then is refused as well (it was made on top of the refused one). */
  let reverting: EditorState | null = null;
  return {
    refuses({ prevEditorState, editorState, dirtyLeaves, dirtyElements, tags }) {
      if (reverting) return true;
      if (probe().gate === 'off' || !isSessionDoc(doc) || !editor.isEditable() || isLanding(editor)) return false;
      if (tags.has(COLLABORATION_TAG) || tags.has(SKIP_COLLAB_TAG)) return false;
      for (const tag of DIRTY_TRACKER_DERIVED_TAGS) if (tags.has(tag)) return false;
      const change = changeOf(prevEditorState, editorState, dirtyLeaves, dirtyElements);
      if (change.chars <= 0 && !change.inserts) return false;
      const held = heldCount(doc);
      const limit = limitOf(held, change);
      if (!limit) return false;
      note(`refused-update ${limit} chars=${change.chars} bound=${change.bound} held=${held.chars}/${held.structs} composing=${editor.isComposing()}`);
      reverting = prevEditorState;
      // Out of the update listeners (where Lexical queues updates); before any socket message, which is a task.
      const composed = composing;
      queueMicrotask(() => {
        const back = reverting;
        reverting = null;
        if (back) editor.setEditorState(back, { tag: SKIP_COLLAB_TAG });
        // A composition that does not fit is refused whole: what it had composed and saved so far is taken out again
        // (a deletion, which the DocDO always admits), and the caret goes back to where it started.
        if (composed) {
          editor.update(() => {
            const node = $getNodeByKey(composed.key);
            if (!$isTextNode(node) || node.getTextContent() === composed.text) return;
            node.setTextContent(composed.text);
            node.select(composed.offset, composed.offset);
          }, { discrete: true });
          note(`composition-taken-out ${composed.text.length}`);
        }
      });
      refuseInput(DOC_LIMIT_NOTICE[limit]);
      return true;
    },
    dispose() {
      stopRoot();
      if (root) gates.delete(root);
      doc.off('beforeTransaction', begin);
      doc.off('afterTransaction', end);
    },
  };
}

/**
 * A code, HTML or formula field's edit of `added` characters less `removed` (its payload is a doc the note names):
 * the limit it would pass, announced, or null. Called before the field writes its payload.
 */
export function refuseFieldEdit(noteDoc: Y.Doc | undefined, added: number, removed: number): boolean {
  if (!noteDoc || probe().gate === 'off' || !isSessionDoc(noteDoc)) return false;
  const held = heldCount(noteDoc);
  const limit = limitOf(held, { chars: added - removed, inserts: added > 0, removes: removed > 0, bound: added > 0 ? BOUND.text : 0 });
  if (!limit) return false;
  note(`refused-field ${limit} +${added} -${removed} held=${held.chars}/${held.structs}`);
  refuseInput(DOC_LIMIT_NOTICE[limit]);
  return true;
}
