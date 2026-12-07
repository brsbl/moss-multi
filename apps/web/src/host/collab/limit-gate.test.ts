// @vitest-environment jsdom
// The limit gate (T9.63): an edit of a note's body the DocDO would refuse is refused in the window, with the DocDO's
// sentence, before it reaches Yjs; nothing the DocDO would admit is refused. The caps are shrunk here so each note is
// small; the journeys hold the real ones.
import { createBinding, syncLexicalUpdateToYjs, syncYjsChangesToLexical, type Binding, type Provider } from '@lexical/yjs';
import { BODY_BINDING_ATTR } from '@moss-multi/protocol/dom-contract';
import { DOC_LIMIT_NOTICE } from '@moss-multi/protocol/sync';
import {
  $createParagraphNode, $createRangeSelection, $createTextNode, $getRoot, $getSelection, $isRangeSelection, $isTextNode, $setSelection,
  COMMAND_PRIORITY_LOW, createEditor, DecoratorNode, SELECTION_CHANGE_COMMAND, SKIP_COLLAB_TAG, type ElementNode, type NodeKey, type TextNode,
  type UpdateListener,
} from 'lexical';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { STRUCT_CAP, TEXT_CHAR_CAP } from '@moss-multi/protocol/limits';
import { countChars } from '@moss-multi/sync/note-size';
import { payloadDocsFor, payloadText } from '@moss-multi/sync/payload-docs';
import { refusalMessage } from '../refusal.ts';
import { bindLimitGate, changeOf, fieldKeyDown, formulaInput, limitOf, refusedKeys, refuseFieldEdit } from './limit-gate.ts';
import { LIMIT_ORIGIN } from './origins.ts';
import { registerUndoClear } from './undo.ts';

const sessionDocs = vi.hoisted(() => new WeakSet<object>());
// The caps are read when used, so a case can raise them above the band counted afresh on every key.
const caps = vi.hoisted(() => ({ text: 200, structs: 1_000 }));
vi.mock('@moss-multi/protocol/limits', async (original) => ({
  ...(await original<object>()), get TEXT_CHAR_CAP() { return caps.text; }, get STRUCT_CAP() { return caps.structs; },
}));
// Only a session's note doc is gated; the session itself (sockets, IndexedDB) is not this test's.
vi.mock('./doc-session.ts', () => ({ isSessionDoc: (doc: object) => sessionDocs.has(doc) }));


const noop = () => {};
const provider = {
  awareness: { getLocalState: () => null, getStates: () => new Map(), on: noop, off: noop, setLocalState: noop, setLocalStateField: noop },
  connect: noop, disconnect: noop, on: noop, off: noop,
} as unknown as Provider;

const measure = vi.fn();
const cleanups: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const measureWas = Object.getOwnPropertyDescriptor(performance, 'measure');
  const clearWas = Object.getOwnPropertyDescriptor(performance, 'clearMeasures');
  Object.defineProperty(performance, 'measure', { configurable: true, writable: true, value: measure });
  Object.defineProperty(performance, 'clearMeasures', { configurable: true, writable: true, value: noop });
  cleanups.push(() => {
    if (measureWas) Object.defineProperty(performance, 'measure', measureWas); else delete (performance as { measure?: unknown }).measure;
    if (clearWas) Object.defineProperty(performance, 'clearMeasures', clearWas); else delete (performance as { clearMeasures?: unknown }).clearMeasures;
  });
  measure.mockClear();
  // The count is the window's: each case starts from a click.
  window.dispatchEvent(new Event('pointerdown'));
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.advanceTimersByTime(10_000);
  vi.useRealTimers();
  document.body.replaceChildren();
});

/**
 * A live note's editor, bound to a session doc as the vendored plugin binds it, its gate in the update listener; with
 * `blocks`, a block after the line for each payload id, as a code, HTML or formula block names its payload.
 */
function note(text: string, blocks: string[] = []) {
  const root = document.createElement('div');
  root.contentEditable = 'true';
  root.setAttribute(BODY_BINDING_ATTR, 'live');
  document.body.appendChild(root);
  const editor = createEditor({ namespace: 'limit-gate-test', nodes: [Block], onError: (error) => { throw error; } });
  editor.setRootElement(root);
  const doc = new Y.Doc();
  sessionDocs.add(doc);
  const binding = createBinding(editor, provider, 'root', doc, new Map([['root', doc]])) as Binding;
  const gate = bindLimitGate(editor, binding);
  let last: Parameters<UpdateListener>[0] | null = null;
  const stop = editor.registerUpdateListener((update) => {
    last = update;
    const { prevEditorState, editorState, dirtyElements, dirtyLeaves, normalizedNodes, tags } = update;
    if (!tags.has(SKIP_COLLAB_TAG) && !gate.refuses({ prevEditorState, editorState, dirtyElements, dirtyLeaves, tags })) {
      syncLexicalUpdateToYjs(binding, provider, prevEditorState, editorState, dirtyElements, dirtyLeaves, normalizedNodes, tags);
    }
  });
  // What reaches the doc from elsewhere (a co-editor, the takeout of a composition) reaches the editor.
  const shared = binding.root.getSharedType();
  const observer: Parameters<typeof shared.observeDeep>[0] = (events, transaction) => {
    if (transaction.origin !== binding) syncYjsChangesToLexical(binding, provider, events as never, transaction.origin instanceof Y.UndoManager, noop);
  };
  shared.observeDeep(observer);
  editor.update(() => {
    $getRoot().clear().append($createParagraphNode().append($createTextNode(text)), ...blocks.map((id) => new Block(id)));
  }, { discrete: true });
  cleanups.push(() => { stop(); shared.unobserveDeep(observer); gate.dispose(); editor.setRootElement(null); doc.destroy(); });
  const run = (): TextNode => {
    const node = $getRoot().getFirstChildOrThrow<ElementNode>().getFirstChild();
    if (!$isTextNode(node)) throw new Error('no text');
    return node;
  };
  return {
    root, editor, doc,
    /** The caret at `at` of the line (the end by default). */
    caret(at?: number) {
      editor.update(() => { const node = run(); const offset = at ?? node.getTextContentSize(); node.select(offset, offset); }, { discrete: true });
    },
    /** Inserts `text` at the selection in one Lexical update, as a paste or Lexical's own key handling does. */
    insert(text: string) {
      editor.update(() => { const selection = $getSelection(); if ($isRangeSelection(selection)) selection.insertText(text); }, { discrete: true });
    },
    /** Deletes the character before the caret, as a Backspace Lexical applies does. */
    erase() {
      editor.update(() => {
        const selection = $getSelection();
        const node = $isRangeSelection(selection) ? selection.anchor.getNode() : null;
        if (!$isTextNode(node) || !selection || !$isRangeSelection(selection) || selection.anchor.offset === 0) return;
        const at = selection.anchor.offset - 1;
        node.spliceText(at, 1, '', true);
      }, { discrete: true });
    },
    line: () => editor.getEditorState().read(() => run().getTextContent()),
    /** The body's characters as the DocDO counts them. */
    held: () => countChars(doc),
    /** The body's text in the editor, its paragraphs joined by newlines. */
    text: () => editor.getEditorState().read(() => $getRoot().getTextContent()),
    binding,
    last: () => last!,
  };
}

/** A key's text reaching the window; true when the gate refused it. */
function key(target: Element, data: string, inputType = 'insertText'): boolean {
  const event = new InputEvent('beforeinput', { inputType, data, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}
function press(target: Element, name: string, init: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event.defaultPrevented;
}
const settle = () => Promise.resolve().then(() => Promise.resolve());

/** A block whose text is in a payload, named by its `__regId`, as a code, HTML or formula block is. */
class Block extends DecoratorNode<null> {
  __regId: string;
  static getType(): string { return 'code-block'; }
  static clone(node: Block): Block { return new Block(node.__regId, node.__key); }
  static importJSON(): Block { return new Block(''); }
  constructor(id: string, key?: NodeKey) {
    super(key);
    this.__regId = id;
  }
  createDOM(): HTMLElement { return document.createElement('div'); }
  updateDOM(): false { return false; }
  decorate(): null { return null; }
  isInline(): false { return false; }
}

describe('limitOf', () => {
  it('refuses text exactly past TEXT_CHAR_CAP and admits it at the cap', () => {
    const insert = (chars: number) => ({ chars, inserts: true, removes: false });
    expect(limitOf({ chars: TEXT_CHAR_CAP - 3, structs: 0 }, insert(3)), 'up to the cap').toBeNull();
    expect(limitOf({ chars: TEXT_CHAR_CAP - 3, structs: 0 }, insert(4)), 'one past it').toBe('text');
    expect(limitOf({ chars: TEXT_CHAR_CAP + 50, structs: 0 }, { chars: 0, inserts: true, removes: true }), 'a note over the cap: a change adding no text').toBeNull();
    expect(limitOf({ chars: TEXT_CHAR_CAP + 50, structs: 0 }, { chars: -1, inserts: false, removes: true }), 'a deletion').toBeNull();
    expect(limitOf({ chars: TEXT_CHAR_CAP, structs: 0 }, { chars: 2, inserts: true, removes: true }), 'a replacement that adds text past it').toBe('text');
  });

  it('refuses an insert only at the struct floor\'s cap, and never a change that removes', () => {
    const insert = { chars: 1, inserts: true, removes: false };
    expect(limitOf({ chars: 0, structs: STRUCT_CAP - 1 }, insert), 'under the cap').toBeNull();
    expect(limitOf({ chars: 0, structs: STRUCT_CAP }, insert), 'at the cap').toBe('structure');
    expect(limitOf({ chars: 0, structs: STRUCT_CAP + 10 }, { chars: 1, inserts: true, removes: true }), 'a change that removes').toBeNull();
    expect(limitOf({ chars: 0, structs: STRUCT_CAP + 10 }, { chars: -3, inserts: false, removes: true }), 'a deletion').toBeNull();
  });
});

describe('changeOf', () => {
  it('counts a replaced selection by its net characters', () => {
    const { editor, last } = note('hello world');
    editor.update(() => {
      const node = $getRoot().getFirstChildOrThrow<ElementNode>().getFirstChildOrThrow<TextNode>();
      node.select(6, 11);
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.insertText('xy');
    }, { discrete: true });
    const { prevEditorState, editorState, dirtyLeaves, dirtyElements } = last();
    expect(changeOf(prevEditorState, editorState, dirtyLeaves, dirtyElements)).toEqual({ chars: -3, inserts: true, removes: true });
  });

  it('counts a removed subtree by all its text', () => {
    const { editor, last } = note('kept');
    editor.update(() => {
      $getRoot().append($createParagraphNode().append($createTextNode('abc')), $createParagraphNode().append($createTextNode('defgh')));
    }, { discrete: true });
    editor.update(() => { for (const block of $getRoot().getChildren().slice(1)) block.remove(); }, { discrete: true });
    const { prevEditorState, editorState, dirtyLeaves, dirtyElements } = last();
    expect(changeOf(prevEditorState, editorState, dirtyLeaves, dirtyElements)).toEqual({ chars: -8, inserts: false, removes: true });
  });

  it('counts a removed block by its payload\'s characters, unless a node after the update still names the payload', () => {
    const editor = createEditor({ namespace: 'limit-gate-blocks', nodes: [Block], onError: (error) => { throw error; } });
    let last: Parameters<UpdateListener>[0] | null = null;
    editor.registerUpdateListener((update) => { last = update; });
    const sizes: Record<string, number> = { a: 50, b: 30 };
    const changed = () => {
      const { prevEditorState, editorState, dirtyLeaves, dirtyElements } = last!;
      return changeOf(prevEditorState, editorState, dirtyLeaves, dirtyElements, (id) => sizes[id] ?? 0);
    };
    editor.update(() => {
      $getRoot().append(
        $createParagraphNode().append($createTextNode('AA')), new Block('a'), $createParagraphNode().append($createTextNode('BB')),
        new Block('b'), new Block('b'),
      );
    }, { discrete: true });
    // AA through BB replaced by six characters: four characters and the block's fifty go.
    editor.update(() => {
      const [first, , third] = $getRoot().getChildren<ElementNode>();
      const selection = $createRangeSelection();
      selection.anchor.set(first.getFirstChildOrThrow<TextNode>().getKey(), 0, 'text');
      selection.focus.set(third.getFirstChildOrThrow<TextNode>().getKey(), 2, 'text');
      $setSelection(selection);
      selection.insertText('Merged');
    }, { discrete: true });
    expect(changed(), 'a replacement holding a block').toEqual({ chars: 6 - 4 - 50, inserts: true, removes: true });
    // One of two blocks naming the same payload goes: the payload is still named, so its characters stay.
    editor.update(() => { $getRoot().getChildren()[1].remove(); }, { discrete: true });
    expect(changed(), 'a block whose payload another still names').toEqual({ chars: 0, inserts: false, removes: true });
    editor.update(() => { $getRoot().getChildren()[1].remove(); }, { discrete: true });
    expect(changed(), 'the last block naming it').toEqual({ chars: -30, inserts: false, removes: true });
  });
});

describe('the formula popover', () => {
  /** The popover's two inputs, for a formula or a variable. */
  function popover(variable: boolean) {
    const box = document.createElement('div');
    box.setAttribute('data-formula-edit-popover', 'true');
    const name = document.createElement('input');
    name.setAttribute('aria-label', 'Formula name');
    const value = document.createElement('input');
    value.setAttribute('aria-label', variable ? 'Variable value' : 'Formula expression');
    box.appendChild(name);
    box.appendChild(value);
    document.body.appendChild(box);
    return { name, value };
  }

  it('gates the input that writes the payload: a formula\'s expression, a variable\'s name', () => {
    const formula = popover(false);
    expect(formulaInput(formula.value), 'a formula\'s expression').toBe(formula.value);
    expect(formulaInput(formula.name), 'a formula\'s name is a property').toBeNull();
    const variable = popover(true);
    expect(formulaInput(variable.name), 'a variable\'s name').toBe(variable.name);
    expect(formulaInput(variable.value), 'a variable\'s value is a property').toBeNull();
    expect(formulaInput(document.createElement('input')), 'an input outside the popover').toBeNull();
  });
});

describe('refusing in the window', () => {
  it('refuses a key with no room before Lexical applies it, and admits a key that fits', () => {
    const page = note('x'.repeat(TEXT_CHAR_CAP - 1));
    page.caret();
    expect(key(page.root, 'a'), 'the last character that fits').toBe(false);
    expect(refusedKeys()).toBe(0);
    page.insert('a');
    expect(page.held()).toBe(TEXT_CHAR_CAP);
    expect(key(page.root, 'b'), 'a key past the cap').toBe(true);
    expect(refusedKeys()).toBe(1);
    expect(refusalMessage(), 'the DocDO\'s sentence').toBe(DOC_LIMIT_NOTICE.text);
    expect(measure, 'the check is timed').toHaveBeenCalledWith('moss-limit-gate', expect.objectContaining({ detail: expect.objectContaining({ refused: 'text' }) }));
    expect(key(page.root, '', 'insertParagraph'), 'Enter adds no text: the text limit does not refuse it').toBe(false);
  });

  it('refuses a paste with no room whole: nothing reaches Yjs, and the editor is set back', async () => {
    const page = note('x'.repeat(TEXT_CHAR_CAP - 10));
    page.caret(5);
    const vector = Y.encodeStateVector(page.doc);
    const before = page.line();
    page.insert('y'.repeat(11));
    expect(Y.encodeStateVector(page.doc), 'nothing was written').toEqual(vector);
    expect(refusedKeys(), 'a paste is one refused key').toBe(1);
    expect(refusalMessage()).toBe(DOC_LIMIT_NOTICE.text);
    await settle();
    expect(page.line(), 'the editor is set back').toBe(before);
    expect(page.editor.getEditorState().read(() => {
      const selection = $getSelection();
      return $isRangeSelection(selection) ? [selection.anchor.offset, selection.isCollapsed()] : null;
    }), 'the caret where it was').toEqual([5, true]);
    page.insert('y'.repeat(10));
    expect(page.held(), 'a paste that fits lands').toBe(TEXT_CHAR_CAP);
    expect(refusedKeys(), 'and clears the count').toBe(0);
  });

  it('keeps the selection change a refused paste and its revert make from everyone: the caret did not move', async () => {
    const page = note('x'.repeat(TEXT_CHAR_CAP - 10));
    page.caret(5);
    page.insert('y'.repeat(11));
    await settle();
    const heard = vi.fn(() => false);
    cleanups.push(page.editor.registerCommand(SELECTION_CHANGE_COMMAND, heard, COMMAND_PRIORITY_LOW));
    page.editor.dispatchCommand(SELECTION_CHANGE_COMMAND, undefined);
    expect(heard, 'the selection change after the revert is no move').not.toHaveBeenCalled();
    page.editor.dispatchCommand(SELECTION_CHANGE_COMMAND, undefined);
    expect(heard, 'the next one is heard').toHaveBeenCalledTimes(1);
    page.insert('y'.repeat(11));
    await settle();
    page.caret(2);
    page.editor.dispatchCommand(SELECTION_CHANGE_COMMAND, undefined);
    expect(heard, 'a selection that did move is heard').toHaveBeenCalledTimes(2);
  });

  it('admits a deletion at the cap', () => {
    const page = note('x'.repeat(TEXT_CHAR_CAP));
    page.caret();
    page.erase();
    expect(page.held()).toBe(TEXT_CHAR_CAP - 1);
    expect(refusedKeys()).toBe(0);
  });

  it('spends a refused key per Backspace, all of them per word deletion, and clears them on a click, a caret key or a key that lands, never on time', () => {
    const page = note('x'.repeat(TEXT_CHAR_CAP));
    page.caret();
    for (const letter of 'abc') expect(key(page.root, letter)).toBe(true);
    expect(refusedKeys()).toBe(3);
    vi.advanceTimersByTime(10 * 60_000);
    expect(refusalMessage(), 'the sentence has cleared').toBe('');
    expect(refusedKeys(), 'time spends nothing').toBe(3);
    expect(press(page.root, 'Backspace'), 'a Backspace aimed at a refused key removes nothing').toBe(true);
    expect(refusalMessage(), 'and says the sentence again').toBe(DOC_LIMIT_NOTICE.text);
    expect(refusedKeys()).toBe(2);
    expect(press(page.root, 'Shift'), 'a modifier alone').toBe(false);
    expect(press(page.root, 'Backspace', { altKey: true }), 'a word deletion').toBe(true);
    expect(refusedKeys(), 'spends them all').toBe(0);
    expect(press(page.root, 'Backspace'), 'with none counted a Backspace is Lexical\'s').toBe(false);

    for (const [name, clear] of [
      ['a click', () => page.root.dispatchEvent(new Event('pointerdown', { bubbles: true }))],
      ['a caret key', () => press(page.root, 'ArrowLeft')],
      ['Escape', () => press(page.root, 'Escape')],
    ] as const) {
      key(page.root, 'd');
      expect(refusedKeys()).toBe(1);
      clear();
      expect(refusedKeys(), name).toBe(0);
    }
    key(page.root, 'd');
    page.erase();
    expect(refusedKeys(), 'a Backspace Lexical applies is no key that lands').toBe(1);
    page.caret();
    expect(key(page.root, 'e'), 'a key that fits').toBe(false);
    expect(refusedKeys(), 'a key that lands clears the count').toBe(0);
  });

  it('leaves a Backspace over a selection to Lexical', () => {
    const page = note('x'.repeat(TEXT_CHAR_CAP));
    page.caret();
    key(page.root, 'a');
    page.editor.update(() => {
      const node = $getRoot().getFirstChildOrThrow<ElementNode>().getFirstChildOrThrow<TextNode>();
      node.select(0, 3);
    }, { discrete: true });
    expect(press(page.root, 'Backspace')).toBe(false);
  });

  it('leaves alone a note the covered-note guard covers, a note open to read, and a doc that is no session\'s', () => {
    const page = note('x'.repeat(TEXT_CHAR_CAP));
    page.caret();
    const dialog = document.createElement('div');
    dialog.setAttribute('data-remote-web-surface-blocking-dialog', 'true');
    dialog.dataset.state = 'open';
    document.body.appendChild(dialog);
    expect(key(page.root, 'a'), 'under an open dialog').toBe(false);
    expect(refusedKeys()).toBe(0);
    dialog.remove();
    page.editor.setEditable(false);
    expect(key(page.root, 'a'), 'not editable').toBe(false);
    page.editor.setEditable(true);
    sessionDocs.delete(page.doc);
    expect(key(page.root, 'a'), 'a fork or a scratch doc').toBe(false);
    page.insert('a');
    expect(page.held(), 'its updates are not checked').toBe(TEXT_CHAR_CAP + 1);
    expect(refusedKeys()).toBe(0);
  });
});

describe('fields inside the body', () => {
  /** A Backspace in `field`; true when the gate took it for a refused key. */
  const backspace = (field: HTMLTextAreaElement, init: KeyboardEventInit = {}): boolean => {
    const event = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true, ...init });
    return fieldKeyDown(event, field) && event.defaultPrevented;
  };

  it('refuses a field edit the note has no room for, and admits one that fits or adds no characters', () => {
    const page = note('x'.repeat(TEXT_CHAR_CAP - 2));
    const field = document.createElement('textarea');
    expect(refuseFieldEdit(page.doc, 2, 0, field), 'two characters that fit').toBe(false);
    expect(refuseFieldEdit(page.doc, 3, 0, field), 'one past the cap').toBe(true);
    expect(refusalMessage()).toBe(DOC_LIMIT_NOTICE.text);
    expect(refuseFieldEdit(page.doc, 3, 3, field), 'a replacement of as many characters').toBe(false);
    expect(refuseFieldEdit(page.doc, 0, 4, field), 'a deletion').toBe(false);
    expect(refuseFieldEdit(undefined, 9, 0, field), 'a field of a note that is not bound').toBe(false);
    sessionDocs.delete(page.doc);
    expect(refuseFieldEdit(page.doc, 9, 0, field), 'a doc that is no session\'s').toBe(false);
  });

  it('counts a field\'s write before the next check: after a paste into a field that fills the note, one key is refused in the window', () => {
    // Caps far above the bands within which every check counts the note afresh, as the real ones are.
    caps.text = 100_000;
    caps.structs = 100_000;
    cleanups.push(() => { caps.text = 200; caps.structs = 1_000; });
    expect([TEXT_CHAR_CAP, STRUCT_CAP], 'declared setup: the caps are read when used').toEqual([100_000, 100_000]);
    const page = note('x'.repeat(10), ['code-1']);
    page.caret();
    // The block's payload arrives after the gate is bound, as a session holds it once the tree names it.
    const payload = payloadText(payloadDocsFor(page.doc).hold('code-1'));
    payload.insert(0, 'seed');
    const field = document.createElement('textarea');
    const room = TEXT_CHAR_CAP - 10 - 4;
    expect(refuseFieldEdit(page.doc, room, 0, field), 'a paste of exactly the room left').toBe(false);
    // Written to the payload as the field writes it, in the payload's own doc.
    payload.insert(4, 'q'.repeat(room));
    expect(refuseFieldEdit(page.doc, 1, 0, field), 'one key in the field after it is refused').toBe(true);
    expect(refusalMessage()).toBe(DOC_LIMIT_NOTICE.text);
    expect(key(page.root, 'a'), 'and one key in the body').toBe(true);
    // A co-editor's deletion in the payload makes room again, before any recount off the key path.
    payload.doc!.transact(() => payload.delete(4, 3), 'peer');
    expect(refuseFieldEdit(page.doc, 3, 0, field), 'the three characters a co-editor took out fit').toBe(false);
    expect(refuseFieldEdit(page.doc, 4, 0, field), 'a fourth does not').toBe(true);
  });

  it('counts each field\'s refused keys as its own, apart from the body\'s', () => {
    const page = note('x'.repeat(TEXT_CHAR_CAP));
    page.caret();
    const first = document.createElement('textarea');
    const second = document.createElement('textarea');
    refuseFieldEdit(page.doc, 1, 0, first);
    refuseFieldEdit(page.doc, 1, 0, first);
    refuseFieldEdit(page.doc, 1, 0, second);
    expect(refusedKeys(), 'the body counts none of them').toBe(0);
    expect(press(page.root, 'Backspace'), 'a Backspace in the body is the body\'s').toBe(false);
    expect(backspace(second), 'the second field\'s one refused key').toBe(true);
    expect(backspace(second), 'spent').toBe(false);
    expect(backspace(first)).toBe(true);
    expect(backspace(first)).toBe(true);
    expect(backspace(first), 'the first field\'s two, spent').toBe(false);
    key(page.root, 'a');
    expect(backspace(first), 'a key refused in the body is not the field\'s').toBe(false);
    refuseFieldEdit(page.doc, 1, 0, first);
    refuseFieldEdit(page.doc, 1, 0, first);
    expect(backspace(first, { metaKey: true }), 'a line deletion').toBe(true);
    expect(backspace(first), 'spends them all').toBe(false);
    refuseFieldEdit(page.doc, 1, 0, first);
    fieldKeyDown(new KeyboardEvent('keydown', { key: 'ArrowLeft' }), first);
    expect(backspace(first), 'a caret key clears the field\'s count').toBe(false);
    refuseFieldEdit(page.doc, 1, 0, first);
    vi.advanceTimersByTime(10 * 60_000);
    expect(backspace(first), 'time does not').toBe(true);
    refuseFieldEdit(page.doc, 1, 0, first);
    window.dispatchEvent(new Event('pointerdown'));
    expect(backspace(first), 'a click does').toBe(false);
  });
});

describe('compositions', () => {
  const compose = (root: HTMLElement, type: 'compositionstart' | 'compositionend') => root.dispatchEvent(new CompositionEvent(type, { bubbles: true }));
  /** A second client of the note, as a co-editor's window holds it. */
  function peerOf(doc: Y.Doc) {
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    cleanups.push(() => { peer.destroy(); });
    return {
      peer,
      /** Inserts `text` at `at` of the first paragraph's text, as the co-editor typing into the same text node. */
      type(at: number, text: string) {
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(peer)));
        const paragraph = (peer.get('root', Y.XmlText).toDelta() as { insert: unknown }[])[0].insert as Y.XmlText;
        // The text node's property map is the paragraph's first item; its characters follow it.
        paragraph.insert(1 + at, text);
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)), 'peer');
      },
    };
  }

  it('takes out a refused composition whole, counts it as one refused key, and clears the undo stacks', async () => {
    const page = note('x'.repeat(TEXT_CHAR_CAP - 2));
    const undo = new Y.UndoManager(page.binding.root.getSharedType(), { trackedOrigins: new Set([page.binding]), captureTimeout: 0 });
    cleanups.push(registerUndoClear(page.doc, () => { undo.clear(); }));
    cleanups.push(() => { undo.destroy(); });
    page.caret();
    const origins: unknown[] = [];
    page.doc.on('afterTransaction', (transaction: Y.Transaction) => { origins.push(transaction.origin); });
    compose(page.root, 'compositionstart');
    // Each step of an input method replaces the text it composed so far (Lexical selects it while composing).
    page.insert('に');
    page.insert('にほ');
    expect(page.held(), 'what fits is written as it is composed').toBe(TEXT_CHAR_CAP);
    expect(undo.undoStack.length, 'and is on the undo stack').toBeGreaterThan(0);
    page.insert('にほん');
    await settle();
    expect(page.held(), 'the refused composition is taken out whole').toBe(TEXT_CHAR_CAP - 2);
    expect(page.line(), 'nothing of it is in her line').toBe('x'.repeat(TEXT_CHAR_CAP - 2));
    expect(refusedKeys(), 'one refused key').toBe(1);
    expect(origins, 'taken out under an origin of its own, which no undo stack tracks').toContain(LIMIT_ORIGIN);
    page.insert('にほんご');
    await settle();
    page.insert('日本語');
    await settle();
    expect(refusedKeys(), 'however many of its updates are refused').toBe(1);
    expect(undo.undoStack.length + undo.redoStack.length, 'the undo stacks are cleared').toBe(0);
    compose(page.root, 'compositionend');
    vi.advanceTimersByTime(0);
    expect(page.held()).toBe(TEXT_CHAR_CAP - 2);
    expect(refusalMessage()).toBe(DOC_LIMIT_NOTICE.text);
    // A composition that fits lands.
    compose(page.root, 'compositionstart');
    page.insert('日本');
    compose(page.root, 'compositionend');
    vi.advanceTimersByTime(0);
    expect(page.line()).toBe(`${'x'.repeat(TEXT_CHAR_CAP - 2)}日本`);
    expect(page.held()).toBe(TEXT_CHAR_CAP);
  });

  it('takes out only this window\'s characters: a co-editor\'s typed into the same text node stay', async () => {
    const page = note('x'.repeat(TEXT_CHAR_CAP - 3));
    const ben = peerOf(page.doc);
    page.caret();
    compose(page.root, 'compositionstart');
    page.insert('に');
    // His caret is at the end of her line, after what she is composing.
    ben.type(TEXT_CHAR_CAP - 2, 'ab');
    await settle();
    expect(page.held(), 'declared setup: the note is full').toBe(TEXT_CHAR_CAP);
    expect(page.line(), 'declared setup: his characters reach her line').toBe(`${'x'.repeat(TEXT_CHAR_CAP - 3)}にab`);
    page.insert('にほ');
    await settle();
    expect(page.line(), 'his characters stay; nothing of her composition does').toBe(`${'x'.repeat(TEXT_CHAR_CAP - 3)}ab`);
    expect(page.held()).toBe(TEXT_CHAR_CAP - 1);
    Y.applyUpdate(ben.peer, Y.encodeStateAsUpdate(page.doc, Y.encodeStateVector(ben.peer)));
    expect(countChars(ben.peer), 'and his copy converges on the same').toBe(TEXT_CHAR_CAP - 1);
  });

  it('takes out a refused composition started in an empty paragraph', async () => {
    const page = note('x'.repeat(TEXT_CHAR_CAP - 1));
    page.editor.update(() => { const empty = $createParagraphNode(); $getRoot().append(empty); empty.select(); }, { discrete: true });
    compose(page.root, 'compositionstart');
    page.insert('に');
    expect(page.held(), 'declared setup: the note is full').toBe(TEXT_CHAR_CAP);
    page.insert('にほ');
    await settle();
    expect(page.held(), 'nothing of it is written').toBe(TEXT_CHAR_CAP - 1);
    expect(page.text(), 'nothing of it is in the note').not.toMatch(/[にほ]/);
    const paragraphs = page.doc.get('root', Y.XmlText).toDelta() as { insert: Y.XmlText }[];
    expect(paragraphs[1].insert.toDelta(), 'nor the text node it made: the empty line is as it was').toEqual([]);
    expect(refusedKeys()).toBe(1);
  });
});
