// Restore one removed passage (A§14): an ordinary edit by this person in the live editor, so Cmd+Z undoes it and it
// never overwrites anyone's newer words. Whole lines go back as the blocks they were, built by Moss's own markdown
// import from the note as it was and put in at their own spot: a list item back into its list, a table row into its
// table, a line into its tab or callout, a line of code into its code block. If that block is gone it is made again
// around them. Words inside a line are pasted through Moss's own markdown paste where they were. If the place is gone,
// the nearest surviving place is used: the block it sat in, then the line beside it, then the end of the note. The pane
// scrolls there.
import { $getAnchorAndFocusForUserState, type UserState } from '@lexical/yjs';
import {
  $createParagraphNode, $createRangeSelection, $getNodeByKey, $getRoot, $getSelection, $isElementNode, $isLineBreakNode, $isRangeSelection,
  $isRootNode, $isTextNode, $parseSerializedNode, $setSelection, PASTE_COMMAND, UNDO_COMMAND, type ElementNode, type LexicalEditor,
  type LexicalNode, type SerializedLexicalNode,
} from 'lexical';
import { createAbsolutePositionFromRelativePosition, createRelativePositionFromJSON, type AbstractType, type RelativePosition } from 'yjs';
import { importMarkdown } from '@moss-multi/sync/converter';
import { bindingOf } from '../collab/binding-registry.ts';
import { $point } from '../collab/undo-caret.ts';

/**
 * The word on every control that puts removed words back. One constant, since the wording is not settled: Moss says
 * "Restored version" for a whole version, and Google Docs says "Restore this version".
 */
export const RESTORE_LABEL = 'Restore';

/** What a passage carries for its way back (packages/sync/src/doc/removals.ts RemovedPassage). */
export interface RestorablePassage {
  markdown: string;
  /** Its place in the note as it was (the event's before). */
  start: number;
  end: number;
  whole: boolean;
  place: { inline: Record<string, unknown> | null; root: Record<string, unknown> | null };
  context: { before: string; after: string };
  /** Cut at the size an event keeps: only its first part goes back. */
  cut?: boolean;
}

const editors = new Map<string, LexicalEditor>();

/** The pane's live, bound editor for docId; returns the unregister. */
export function registerLiveEditor(docId: string, editor: LexicalEditor): () => void {
  editors.set(docId, editor);
  return () => {
    if (editors.get(docId) === editor) editors.delete(docId);
  };
}

export const liveEditorOf = (docId: string): LexicalEditor | null => editors.get(docId) ?? null;

/** A markdown line as plain text, to find the block it became. */
const plainOf = (line: string) => line.replace(/^\s*(?:[#>]+|[-*+]|\d+[.)]|- \[[ xX]\])\s*/, '').replace(/[*_~`[\]]|\(([^()]*)\)/g, '').trim();

/** The root index the passage's text context names: after the line before it, else before the line after it. */
function $indexByContext(passage: RestorablePassage): number | null {
  const children = $getRoot().getChildren();
  const lineBefore = passage.context.before.split('\n').map(plainOf).filter(Boolean).pop();
  const lineAfter = passage.context.after.split('\n').map(plainOf).find(Boolean);
  const texts = children.map((child) => child.getTextContent().trim());
  if (lineBefore) {
    const at = texts.lastIndexOf(lineBefore);
    if (at !== -1) return at + 1;
    const near = texts.findIndex((text) => text.length > 0 && (text.endsWith(lineBefore) || lineBefore.endsWith(text)));
    if (near !== -1) return near + 1;
  }
  if (lineAfter) {
    const at = texts.indexOf(lineAfter);
    if (at !== -1) return at;
  }
  return null;
}

// ---- The blocks a whole-lines passage was, from the note as it was ----

/** Marks where a passage starts and ends in the markdown it is imported from; private-use characters, stripped after. */
const OPEN = '\uE000';
const CLOSE = '\uE001';
const TABLE_LINE = /^\s*\|/;
/** A table's divider row (`| --- | --- |`). */
export function isTableDivider(line: string): boolean {
  const trimmed = line.trim();
  const body = trimmed.startsWith('|') ? trimmed.slice(1).trimStart() : trimmed;
  return /^:?-{3}/.test(body);
}

/** Characters of a line's own markdown before its words: a list or task marker, a heading's hashes, a quote, a cell's pipe. */
export function linePrefix(line: string): number {
  if (TABLE_LINE.test(line)) return /^\s*\|\s*/.exec(line)?.[0].length ?? 0;
  return /^\s*(?:>\s?)*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)?/.exec(line)?.[0].length ?? 0;
}

/** Characters after a line's words: a table row's closing pipe. */
function lineSuffix(line: string): number {
  if (!TABLE_LINE.test(line)) return 0;
  let words = line.trimEnd();
  if (words.endsWith('|')) words = words.slice(0, -1).trimEnd();
  return line.length - words.length;
}

function marked(source: string, start: number, end: number): string {
  const firstEnd = source.indexOf('\n', start);
  const first = source.slice(start, firstEnd === -1 || firstEnd > end ? end : firstEnd);
  const open = start + Math.min(linePrefix(first), first.length);
  const last = source.slice(Math.max(source.lastIndexOf('\n', end - 1) + 1, start), end);
  const close = Math.max(open, end - lineSuffix(last));
  return source.slice(0, open) + OPEN + source.slice(open, close) + CLOSE + source.slice(close);
}

interface Structure {
  /** The blocks (or, inside a code block, the text) the passage was, as Lexical JSON. */
  units: SerializedLexicalNode[];
  /** Their parent and its ancestors up to the root, outermost last, each without children: made again when gone. */
  chain: SerializedLexicalNode[];
  /** The parent's type ('root' at the top). */
  parentType: string;
  /** Text inside a block that keeps other content (a line of code): put in as text. */
  text: string | null;
}

const $json = (node: LexicalNode): SerializedLexicalNode => {
  const json = node.exportJSON() as SerializedLexicalNode & { children?: SerializedLexicalNode[] };
  if ($isElementNode(node)) json.children = node.getChildren().map($json);
  return json;
};

/** No header row: a table row restored on its own goes in as an ordinary row. */
const bodyRow = (json: SerializedLexicalNode): SerializedLexicalNode => {
  const node = json as SerializedLexicalNode & { headerState?: number; children?: SerializedLexicalNode[] };
  return { ...node, ...(node.headerState !== undefined ? { headerState: 0 } : {}), ...(node.children ? { children: node.children.map(bodyRow) } : {}) } as SerializedLexicalNode;
};

/** What a whole-lines passage was, read with Moss's own import from the note as it was (or the passage alone). */
export function structureOf(passage: RestorablePassage, before: string | null): Structure | null {
  const inBefore = before !== null && passage.end > passage.start && before.slice(passage.start, passage.end) === passage.markdown;
  const source = inBefore ? before : passage.markdown;
  let text = marked(source, inBefore ? passage.start : 0, inBefore ? passage.end : source.length);
  const alone = !inBefore && TABLE_LINE.test(passage.markdown) && !passage.markdown.split('\n').some(isTableDivider);
  if (alone) {
    // A row on its own is no table to the import: a divider after it makes one, its cells read as the row's.
    const nl = text.indexOf('\n');
    const first = nl === -1 ? text : text.slice(0, nl);
    const divider = '|' + ' --- |'.repeat(Math.max(1, first.split('|').length - 2));
    text = nl === -1 ? text + '\n' + divider : first + '\n' + divider + text.slice(nl);
  }
  let structure: Structure | null = null;
  try {
    const headless = importMarkdown(text);
    headless.update(() => {
      const root = $getRoot();
      const texts = root.getAllTextNodes();
      const first = texts.findIndex((node) => node.getTextContent().includes(OPEN));
      let last = -1;
      for (let k = texts.length - 1; k >= 0; k -= 1) {
        if (texts[k]!.getTextContent().includes(CLOSE)) {
          last = k;
          break;
        }
      }
      if (first === -1 || last < first) return;
      const range = texts.slice(first, last + 1);
      const inRange = new Set(range.map((node) => node.getKey()));
      for (const node of range) {
        const stripped = node.getTextContent().split(OPEN).join('').split(CLOSE).join('');
        if (stripped === node.getTextContent()) continue;
        if (stripped) node.setTextContent(stripped);
        else node.remove();
      }
      const covered = (node: LexicalNode): boolean => {
        if (!$isElementNode(node)) return inRange.has(node.getKey());
        const all = node.getAllTextNodes();
        return all.length > 0 && all.every((child) => inRange.has(child.getKey()));
      };
      const tops: LexicalNode[] = [];
      for (const node of range) {
        if (!node.isAttached()) continue;
        let top: LexicalNode = node;
        // A row restored on its own stays a row: the table made around it for the import is not part of it.
        for (let parent = top.getParent(); parent && !$isRootNode(parent) && covered(parent) && !(alone && top.getType() === 'tablerow'); parent = top.getParent()) top = parent;
        if (!tops.includes(top)) tops.push(top);
      }
      const parent = tops[0]?.getParent();
      if (!parent || tops.some((top) => top.getParent() !== parent)) return;
      const kids = parent.getChildren();
      const units = kids.slice(Math.min(...tops.map((top) => kids.indexOf(top))), Math.max(...tops.map((top) => kids.indexOf(top))) + 1);
      const chain: SerializedLexicalNode[] = [];
      for (let up: ElementNode | null = parent; up && !$isRootNode(up); up = up.getParent()) chain.push({ ...up.exportJSON(), children: [] } as SerializedLexicalNode);
      const textual = units.some((unit) => !$isElementNode(unit));
      structure = {
        units: units.map((unit) => (alone ? bodyRow($json(unit)) : $json(unit))),
        chain,
        parentType: $isRootNode(parent) ? 'root' : parent.getType(),
        text: textual ? units.map((unit) => ($isLineBreakNode(unit) ? '\n' : unit.getTextContent())).join('') : null,
      };
    }, { discrete: true });
  } catch {
    return null;
  }
  return structure;
}

// ---- Where it goes back ----

type Binding = NonNullable<ReturnType<typeof bindingOf>>;

function resolver(binding: Binding) {
  return (json: Record<string, unknown> | null): { relative: RelativePosition; type: AbstractType<unknown>; index: number } | null => {
    if (!json) return null;
    try {
      const relative = createRelativePositionFromJSON(json);
      const absolute = createAbsolutePositionFromRelativePosition(relative, binding.doc);
      if (!absolute || absolute.type._item?.deleted) return null;
      return { relative, type: absolute.type, index: absolute.index };
    } catch {
      return null;
    }
  };
}

/** The live point a relative position names, as Lexical sees it. */
function $pointAt(binding: Binding, relative: RelativePosition) {
  const ends = $getAnchorAndFocusForUserState(binding, { anchorPos: relative, focusPos: relative } as UserState);
  return $point(ends.anchorKey, ends.anchorOffset);
}

const $isEmptyBlock = (node: LexicalNode) =>
  $isElementNode(node) && node.getTextContent().trim() === '' && node.getChildren().every((child) => $isTextNode(child) || $isLineBreakNode(child));

/** A line of code (or text kept beside other content) back into its block, with its own line end. */
function $insertText(binding: Binding, passage: RestorablePassage, text: string): string | null {
  const at = resolver(binding)(passage.place.inline);
  const point = at ? $pointAt(binding, at.relative) : null;
  if (!point) return null;
  let block: LexicalNode | null = $getNodeByKey(point[0]);
  while (block && !$isRootNode(block) && block.getType() !== 'code') block = block.getParent();
  if (!block || $isRootNode(block) || !$isElementNode(block)) return null;
  let offset = 0;
  const children = block.getChildren();
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]!;
    if (point[2] === 'element' && point[0] === block.getKey() && index === point[1]) break;
    if (child.getKey() === point[0]) {
      offset += point[1];
      break;
    }
    offset += child.getTextContentSize();
  }
  const full = block.getTextContent();
  const head = full.slice(0, offset);
  const rest = full.slice(offset);
  const inserted = head === '' || head.endsWith('\n') ? (rest === '' ? text : text + '\n') : '\n' + text;
  const selection = $createRangeSelection();
  selection.anchor.set(point[0], point[1], point[2]);
  selection.focus.set(point[0], point[1], point[2]);
  $setSelection(selection);
  selection.insertRawText(inserted);
  return block.getKey();
}

/** Whole lines back as the blocks they were, at their own spot; their block made again when it is gone. */
function $insertBlocks(binding: Binding, passage: RestorablePassage, structure: Structure): string | null {
  const resolve = resolver(binding);
  const rootType = binding.root.getSharedType() as unknown as AbstractType<unknown>;
  // Where each level of the chain may take the blocks: the parent itself, then each ancestor, then the root.
  const levels = [structure.parentType, ...structure.chain.slice(1).map((json) => json.type), 'root'];
  let container: ElementNode | null = null;
  let level = -1;
  let index = 0;
  let replace: LexicalNode | null = null;
  const at = resolve(passage.place.inline);
  const point = at && at.type !== rootType ? $pointAt(binding, at.relative) : null;
  if (point) {
    let below: LexicalNode | null = point[2] === 'element' ? null : $getNodeByKey(point[0]);
    let current: LexicalNode | null = point[2] === 'element' ? $getNodeByKey(point[0]) : below?.getParent() ?? null;
    while (current) {
      const found = levels.indexOf($isRootNode(current) ? 'root' : current.getType());
      if (found !== -1 && $isElementNode(current)) {
        container = current;
        level = found;
        break;
      }
      below = current;
      current = current.getParent();
    }
    if (container) {
      if (!below) index = point[1];
      else {
        index = below.getIndexWithinParent();
        if ($isEmptyBlock(below)) replace = below;
        else if (point[2] === 'text' && point[1] > 0) index += 1;
      }
    }
  }
  if (!container) {
    const root = $getRoot();
    const there = resolve(passage.place.root);
    const found = there && there.type === rootType ? there.index : $indexByContext(passage);
    container = root;
    level = levels.indexOf('root');
    index = Math.max(0, Math.min(found ?? root.getChildrenSize(), root.getChildrenSize()));
  }
  let nodes = structure.units.map((json) => $parseSerializedNode(json));
  // The block they were in is gone: made again around them, up to the level found.
  for (let up = 0; up < level; up += 1) {
    const wrapper = $parseSerializedNode(structure.chain[up]!) as ElementNode;
    wrapper.append(...nodes);
    nodes = [wrapper];
  }
  const firstNode = nodes[0];
  if (!firstNode) return null;
  if (replace && replace.getType() === firstNode.getType()) {
    replace.replace(firstNode);
    let previous = firstNode;
    for (const node of nodes.slice(1)) {
      previous.insertAfter(node);
      previous = node;
    }
  } else {
    const next = container.getChildren()[index];
    if (next) for (const node of nodes) next.insertBefore(node);
    else container.append(...nodes);
  }
  return firstNode.getKey();
}

type Placed = { key: string } | null;

/**
 * Words inside a line: puts the selection where they go back, inside one update, a collapsed caret in its words'
 * block, or an empty paragraph of its own between blocks. Returns the node to scroll to.
 */
function place(editor: LexicalEditor, passage: RestorablePassage): Placed {
  const binding = bindingOf(editor);
  if (!binding) return null;
  const resolve = resolver(binding);
  const root = binding.root.getSharedType() as unknown as AbstractType<unknown>;
  let placed: Placed = null;
  editor.update(() => {
    const at = resolve(passage.place.inline);
    if (at && at.type !== root) {
      const point = $pointAt(binding, at.relative);
      if (point) {
        const selection = $createRangeSelection();
        selection.anchor.set(...point);
        selection.focus.set(...point);
        $setSelection(selection);
        placed = { key: point[0] };
        return;
      }
    }
    const children = $getRoot().getChildren();
    const there = resolve(passage.place.root);
    let index = there && there.type === root ? there.index : $indexByContext(passage);
    if (index === null) index = children.length;
    index = Math.max(0, Math.min(index, children.length));
    const paragraph = $createParagraphNode();
    const next: LexicalNode | undefined = children[index];
    if (next) next.insertBefore(paragraph);
    else $getRoot().append(paragraph);
    paragraph.select();
    placed = { key: paragraph.getKey() };
  }, { discrete: true });
  return placed;
}

/** The top-level element holding key, to scroll to. */
function blockElement(editor: LexicalEditor, key: string): HTMLElement | null {
  let element: HTMLElement | null = null;
  editor.getEditorState().read(() => {
    let node = $getNodeByKey(key);
    while (node && node.getParent() && node.getParent() !== $getRoot()) node = node.getParent();
    if (node) element = editor.getElementByKey(node.getKey());
  });
  return element;
}

/** Pastes markdown at the selection as Moss pastes it. */
function paste(editor: LexicalEditor, markdown: string): void {
  const data = new DataTransfer();
  data.setData('text/markdown', markdown);
  data.setData('text/plain', markdown);
  editor.dispatchCommand(PASTE_COMMAND, new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
}

/**
 * Puts passage back into editor where it was. before is the note as it was (the event's), which whole lines are read
 * from; null when it is no longer kept. True once it is in; false when there is no bound editor to write through.
 */
export function restorePassage(editor: LexicalEditor, passage: RestorablePassage, before: string | null = null): boolean {
  const binding = editor.isEditable() ? bindingOf(editor) : null;
  if (!binding) return false;
  if (passage.whole) {
    const structure = structureOf(passage, before);
    if (structure) {
      let key: string | null = null;
      editor.update(() => {
        key = structure.text !== null ? $insertText(binding, passage, structure.text) : $insertBlocks(binding, passage, structure);
      }, { discrete: true });
      if (key) {
        blockElement(editor, key)?.scrollIntoView({ block: 'center' });
        return true;
      }
    }
  }
  const placed = place(editor, passage) as Placed;
  if (!placed) return false;
  paste(editor, passage.markdown);
  // A whole-lines paste into the empty paragraph made for it can leave the paragraph behind, empty: it goes, in the
  // same undo step (one capture window).
  let landed = placed.key;
  editor.update(() => {
    const made = $getNodeByKey(placed.key);
    const selection = $getSelection();
    if ($isRangeSelection(selection)) landed = selection.anchor.key;
    if (passage.whole && made && made.isAttached() && made.getTextContent() === '' && made.getParent()?.getChildrenSize() !== 1) {
      const sibling = made.getPreviousSibling() ?? made.getNextSibling();
      if (landed === made.getKey() && sibling) landed = sibling.getKey();
      made.remove();
    }
  }, { discrete: true });
  blockElement(editor, landed)?.scrollIntoView({ block: 'center' });
  return true;
}

/** Undoes this person's last step in editor: the pill's Undo after a restore. */
export function undoIn(editor: LexicalEditor): void {
  editor.dispatchCommand(UNDO_COMMAND, undefined);
}
