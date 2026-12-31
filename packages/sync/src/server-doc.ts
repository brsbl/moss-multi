// The DocDO's headless side (A§5.1, A§12): moss's converter editor bound (V1) to a mirror Y.Doc, serverWrite for
// every server-side content write, the seed, and markdown export, which reads the live doc in place. Typechecks reach
// the vendored converter modules through src/moss-modules.d.ts.
import { createYjsBinding, syncLexicalUpdateToYjs, syncYjsChangesToLexical, type Binding, type Provider } from '@lexical/yjs';
import { registerList } from '@lexical/list';
import { $createMarkNode, $isMarkNode } from '@lexical/mark';
import { $normalizeFormatWhitespace } from '@moss-desktop/renderer/editor/markdown/format-whitespace';
import { refusingSpentImports } from '@moss-desktop/renderer/editor/markdown/linear-import';
import {
  $addUpdateTag, $createParagraphNode, $getRoot, $isDecoratorNode, $isElementNode, $isTextNode, COLLABORATION_TAG, SKIP_SCROLL_INTO_VIEW_TAG, TextNode,
  type ElementNode, type LexicalEditor, type LexicalNode,
} from 'lexical';
import * as Y from 'yjs';
import { unitText } from '@moss-multi/core/comment-units';
import { readField } from '@moss-multi/core/doc-fields';
import { hashDoc, regRefs, type Spot } from '@moss-multi/core/suggest/apply';
import { BLOCK_CHAR } from '@moss-multi/core/tree-anchor';
import { composeFrontmatter, importFrontmatter, isSheetPage, readFrontmatter } from '@moss-multi/core/frontmatter';
import { $importNoteBody, createConverterEditor, exportMarkdown, withSheetWidths } from './converter/index.ts';
import { hydrateSheetWidths, landSheetWidths } from './sheet-widths.ts';
import { $recomputeExportFormulas } from './formula-export.ts';
import { bindRegisters, clientEditorReads } from './registers.ts';
import { excludedPropertiesFor } from './excluded-properties.ts';
import { leanDefaultsOf, type LeanDefaults } from './lean-defaults.ts';
import { PAYLOAD_LOADED, PayloadDocs, payloadDocsFor } from './payload-docs.ts';
import { forkBodyOps } from './suggest/fork-ops.ts';

export const SERVER_SEED = 'server-seed';
export const SERVER_IMPORT = 'server-import';
const HYDRATE = Symbol('hydrate');

/**
 * Where a note's payloads live for its server-side readers and writers (A§10.10): the DocDO's store, which reads only
 * payloads an element names; or, for a doc outside a DocDO, its payload docs in memory.
 */
export interface PayloadSource {
  /** A named payload's state, or null. */
  read(id: string): Uint8Array | null;
  /** Any id the note knows, withheld ones included. */
  has(id: string): boolean;
  /** A server write to payload `id`. */
  write(id: string, update: Uint8Array): void;
  /** Stored bytes of every payload the note holds, withheld ones included, for the state cap (A§10). */
  totalBytes(): number;
  /** Stored bytes of payload `id`; 0 when the note has none. */
  bytesOf(id: string): number;
}

const sources = new WeakMap<Y.Doc, PayloadSource>();

/** Measurement only (scripts/measure-memory.mjs): called between a server write's or an export's phases. */
export const phases: { mark: ((phase: string) => void) | null } = { mark: null };
const mark = (phase: string) => phases.mark?.(phase);

export function attachPayloadSource(live: Y.Doc, source: PayloadSource): void {
  sources.set(live, source);
}

/** `live`'s payloads: the attached source, or its in-memory payload docs. */
export function payloadSourceOf(live: Y.Doc): PayloadSource {
  const attached = sources.get(live);
  if (attached) return attached;
  const host = payloadDocsFor(live);
  return {
    read: (id) => {
      const doc = host.get(id);
      return doc ? Y.encodeStateAsUpdate(doc) : null;
    },
    has: (id) => host.has(id),
    write: (id, update) => Y.applyUpdate(host.hold(id), update, SERVER_IMPORT),
    totalBytes: () => [...host.docs.values()].reduce((sum, doc) => sum + Y.encodeStateAsUpdate(doc).byteLength, 0),
    bytesOf: (id) => {
      const doc = host.get(id);
      return doc ? Y.encodeStateAsUpdate(doc).byteLength : 0;
    },
  };
}

const noop = () => {};
/** Server bindings need the provider's shape, not a network: no cursor sync, no mutation listeners (A§12). */
export const provider = {
  awareness: { getLocalState: () => null, getStates: () => new Map(), on: noop, off: noop, setLocalState: noop, setLocalStateField: noop },
  connect: noop,
  disconnect: noop,
  on: noop,
  off: noop,
} as unknown as Provider;

/**
 * A V1 binding of `editor` to `doc`, with the client's exclusions, so the server writes and reads the same fields the
 * browser does (A§10.9). The binding reads each node type's defaults in an update of its own, committed here: left to
 * commit in a microtask, it held the editor, and everything bound to it, until the caller returned. With `ownTypeMap`
 * (the patched @lexical/yjs) it keeps its map from Yjs types to collab nodes to itself and writes nothing to `doc`;
 * otherwise it tags `doc`'s types, which costs less, for a mirror whose doc it owns.
 */
export function bindingOf(editor: LexicalEditor, doc: Y.Doc, ownTypeMap = false): Binding {
  let binding!: Binding;
  editor.update(() => {
    binding = createYjsBinding({ editor, id: 'root', doc, docMap: new Map([['root', doc]]), excludedProperties: excludedPropertiesFor(editor), ownTypeMap });
  }, { discrete: true });
  return binding;
}

let leanDefaults: LeanDefaults | undefined;
/** The lean defaults of every node class the converter registers (A§10.11), read once from a throwaway binding. */
export function serverLeanDefaults(): LeanDefaults {
  if (!leanDefaults) {
    const doc = new Y.Doc();
    leanDefaults = leanDefaultsOf(bindingOf(createConverterEditor(), doc)) ?? new Map();
    doc.destroy();
  }
  return leanDefaults;
}

export interface Mirror {
  doc: Y.Doc;
  editor: LexicalEditor;
  binding: Binding;
  /** Each payload the mutation wrote, as one update. */
  written: () => [string, Uint8Array][];
  /** A payload's doc as the mirror holds it, once loaded. */
  payload: (id: string) => Y.Doc | undefined;
  dispose: () => void;
}

/** A state a write starts from instead of `live`'s (a restore's base, A§14): the note's, and each payload's. */
export interface MirrorBase {
  state: Uint8Array;
  payload(id: string): Uint8Array | null;
}

/**
 * A headless editor bound to a fresh Y.Doc that holds `live`'s state (or `base`), with the hydration committed.
 * Payloads load on first read, from the named ones only.
 */
export function mirrorOf(live: Y.Doc, base?: MirrorBase, client?: number): Mirror {
  const doc = new Y.Doc();
  if (client !== undefined) doc.clientID = client;
  const source = payloadSourceOf(live);
  const payloads = new PayloadDocs((id) => (base ? base.payload(id) : source.read(id)), (id) => source.has(id));
  const writes = new Map<string, Uint8Array[]>();
  payloads.onHold((id, held) => {
    if (client !== undefined) held.clientID = client;
    held.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === PAYLOAD_LOADED) return;
      const list = writes.get(id);
      if (list) list.push(update); else writes.set(id, [update]);
    });
  });
  const editor = createConverterEditor();
  // Moss's live editor runs these transforms on imports before its binding writes them.
  const stopLists = registerList(editor);
  const stopWhitespace = editor.registerNodeTransform(TextNode, $normalizeFormatWhitespace);
  const binding = bindingOf(editor, doc);
  const stopUpdates = editor.registerUpdateListener(({ prevEditorState, editorState, dirtyElements, dirtyLeaves, normalizedNodes, tags }) => {
    syncLexicalUpdateToYjs(binding, provider, prevEditorState, editorState, dirtyElements, dirtyLeaves, normalizedNodes, tags);
  });
  const stopRegisters = bindRegisters(editor, doc, { serializedImports: true, payloads });
  const root = binding.root.getSharedType();
  const observer: Parameters<Y.XmlText['observeDeep']>[0] = (events, transaction) => {
    if (transaction.origin !== binding) syncYjsChangesToLexical(binding, provider, events as never, false, noop);
  };
  root.observeDeep(observer);
  // The hydration commits on its own, under the collaboration tag, before any mutation runs. The observer's update
  // nests in this discrete one: on its own it would queue its commit in a microtask, which held the whole mirror until
  // the caller returned.
  editor.update(() => Y.applyUpdate(doc, base?.state ?? Y.encodeStateAsUpdate(live), HYDRATE), { discrete: true, skipTransforms: true });
  hydrateSheetWidths(editor, binding);
  return {
    doc,
    editor,
    binding,
    written: () => [...writes].map(([id, updates]) => [id, Y.mergeUpdates(updates)]),
    payload: (id) => payloads.get(id),
    dispose: () => {
      stopRegisters();
      stopUpdates();
      stopWhitespace();
      stopLists();
      root.unobserveDeep(observer);
      payloads.destroy();
      doc.destroy();
    },
  };
}

/** Runs `mutate` and its follow-ups on the mirror's editor. */
function runMutation(mirror: Mirror, mutate: Mutate): void {
  let rest = null as ReturnType<Mutate>;
  mirror.editor.update(() => {
    rest = mutate(mirror.doc);
  }, { discrete: true });
  // Each follow-up runs in its own update, so the binding syncs it separately; transforms ran with the first.
  const step = rest;
  if (typeof step === 'function') {
    let more = true;
    while (more) {
      mirror.editor.update(() => {
        more = step();
      }, { discrete: true, skipTransforms: true });
    }
  }
  landSheetWidths(mirror.editor, mirror.binding);
}

/** What `mutate` changes: an update against `live`'s state, and each payload it wrote. */
function mirrorDiff(live: Y.Doc, mutate: Mutate, verify?: Verify, base?: MirrorBase): { diff: Uint8Array; payloads: [string, Uint8Array][] } {
  const mirror = mirrorOf(live, base);
  try {
    mark('write: mirror hydrated');
    const hydrated = Y.encodeStateVector(mirror.doc);
    runMutation(mirror, mutate);
    mark('write: mutated');
    // Taken before `verify`, which may edit the mirror to read it (an export recomputes formulas); those edits are dropped.
    const diff = Y.encodeStateAsUpdate(mirror.doc, hydrated);
    mark('write: diff encoded');
    const payloads = mirror.written();
    verify?.(mirror);
    return { diff, payloads };
  } finally {
    mirror.dispose();
  }
}

/**
 * A write made as a fork under the leased Yjs client `client` (a CLI `--suggest`, docs/design/suggestions.md §5): `mutate`
 * runs on a mirror of `live` exactly as in serverWrite, and what it wrote comes back as record ops, one for the note and
 * one per payload it touched, each carrying only its own transactions' deletes (never the doc's whole delete set, which
 * accept would read as outdated). The note's removals are split into one op per unbroken run, and the places it
 * changes go into `spots` (fork-ops.ts). `live` is not written.
 */
export function forkWrite(live: Y.Doc, client: number, mutate: Mutate, verify?: Verify, spots?: Map<string, Spot[]>): { doc: string; update: Uint8Array }[] {
  const mirror = mirrorOf(live, undefined, client);
  try {
    const updates: Uint8Array[] = [];
    mirror.doc.on('update', (update: Uint8Array) => updates.push(update));
    runMutation(mirror, mutate);
    const ops: { doc: string; update: Uint8Array }[] = [];
    const add = (id: string, doc: Y.Doc | undefined, before: Y.Doc | null, update: Uint8Array) => {
      const split = doc ? forkBodyOps(doc, before, client, update) : { updates: [update], spots: [] };
      for (const one of split.updates) ops.push({ doc: id, update: one });
      if (spots && split.spots.length) spots.set(id, split.spots);
    };
    // The note's payloads as stored, held in memory or not, read as accept reads them (review.ts Payloads).
    const source = spots ? payloadSourceOf(live) : null;
    const read = new Map<string, Y.Doc | null>();
    const stored = (id: string): Y.Doc | null => {
      if (!source) return null;
      if (!read.has(id)) {
        const state = source.read(id);
        const doc = state ? new Y.Doc({ gc: false, guid: id }) : null;
        if (doc && state) Y.applyUpdate(doc, state);
        read.set(id, doc);
      }
      return read.get(id)!;
    };
    try {
      if (updates.length) add('body', mirror.doc, live, Y.mergeUpdates(updates));
      for (const [id, update] of mirror.written()) add(id, mirror.payload(id), stored(id), update);
      if (spots) {
        // A payload dropped with its block (a code block removed): a line typed into it, or deleted from it, since would
        // go with it. An empty block may have no stored payload yet: it hashes as an empty doc.
        const kept = regRefs(mirror.doc);
        for (const id of regRefs(live).keys()) if (!kept.has(id) && !spots.has(id)) spots.set(id, [['*', hashDoc(stored(id))]]);
      }
    } finally {
      for (const doc of read.values()) doc?.destroy();
    }
    verify?.(mirror);
    return ops;
  } finally {
    mirror.dispose();
  }
}

/**
 * A server write's mutation, run inside a headless update. It may return a follow-up to run in later updates of the
 * same write until it returns false.
 */
export type Mutate = (doc: Y.Doc) => void | null | (() => boolean);

/** Admission for a server write: the note's diff and each payload's; throws to refuse. */
export type Admit = (diff: Uint8Array, payloads: [string, Uint8Array][]) => void;

/** A check of the mutated mirror before anything is written; throws to refuse the write. Its own edits are not written. */
export type Verify = (mirror: Mirror) => void;

/**
 * The one server-side content writer (seed and import now; push, restore and accept later): run `mutate` inside a
 * headless update on a hydrated mirror, hand the mirror's diffs to `admit` (which throws to refuse them), then write
 * the payloads it changed and apply the note's diff to the live doc under `origin`. `verify` reads the mutated mirror
 * first and throws to refuse. The mirror (its editor and Y.Doc) is unreachable before the diff applies, so the two
 * never share the heap. Returns whether the live doc changed.
 */
export function serverWrite(live: Y.Doc, origin: unknown, mutate: Mutate, admit: Admit = noop, verify?: Verify, base?: MirrorBase): boolean {
  const { diff, payloads } = mirrorDiff(live, mutate, verify, base);
  mark('write: mirror released');
  admit(diff, payloads);
  const source = payloadSourceOf(live);
  for (const [id, update] of payloads) source.write(id, update);
  let changed = false;
  const onUpdate = () => {
    changed = true;
  };
  live.on('update', onUpdate);
  try {
    Y.applyUpdate(live, diff, origin);
  } finally {
    live.off('update', onUpdate);
  }
  mark('write: applied');
  return changed;
}

export const rootIsEmpty = (doc: Y.Doc): boolean => doc.get('root', Y.XmlText).length === 0;

/** One empty paragraph into an empty root, under `server-seed`. Title and frontmatter stay empty. */
export function seedEmptyParagraph(live: Y.Doc): boolean {
  if (!rootIsEmpty(live)) return false;
  return serverWrite(live, SERVER_SEED, () => {
    const root = $getRoot();
    if (root.getChildrenSize() === 0) root.append($createParagraphNode());
  });
}

/**
 * A new Sheet's room for an intro (docs/design/sheet-page.md): an empty paragraph above a table that opens its body, so
 * Enter from the title lands there and not in the first column's title. Markdown cannot hold an empty paragraph, so the
 * file stays as written.
 */
export function seedSheetIntro(live: Y.Doc, admit?: Admit): boolean {
  if (!isSheetPage(readFrontmatter(live))) return false;
  return serverWrite(live, SERVER_IMPORT, () => {
    const first = $getRoot().getFirstChild();
    if (first?.getType() === 'table') first.insertBefore($createParagraphNode());
  }, admit);
}

/** Where one imported comment's markers sat: its first and last unit (text-mode ordinals), and whether a decorator held it. */
export interface MarkRange {
  first: number;
  last: number;
  block: boolean;
}

/** What marker import recorded over the mark-transparent tree, and that tree's unit text to align it with the live doc. */
export interface ImportedMarks {
  ranges: Map<string, MarkRange>;
  text: string;
}

type Commentable = LexicalNode & { getCommentIds(): string[]; setCommentIds(ids: string[]): void };
const isCommentable = (node: LexicalNode): node is Commentable =>
  typeof (node as Partial<Commentable>).getCommentIds === 'function' && typeof (node as Partial<Commentable>).setCommentIds === 'function';
const isMark = (node: LexicalNode): node is ElementNode & { getIDs(): string[] } => node.getType() === 'mark' && $isElementNode(node);

/**
 * Records each comment id's units (MarkNodes and decorator ids, in the order anchor-frame counts units), then unwraps
 * every MarkNode and clears every decorator's ids, so nothing of a comment stays in the tree (comments.md §11, §13).
 */
function $stripCommentMarks(): ImportedMarks {
  const ranges = new Map<string, MarkRange>();
  const marks: ElementNode[] = [];
  const parts: string[] = [];
  let at = 0;
  const note = (ids: readonly string[], first: number, last: number, block: boolean) => {
    for (const id of ids) {
      const range = ranges.get(id);
      if (range) {
        range.last = last;
        range.block = false;
      } else {
        ranges.set(id, { first, last, block });
      }
    }
  };
  const visit = (node: LexicalNode, ids: readonly string[]) => {
    if ($isTextNode(node)) {
      const text = node.getTextContent();
      if (text.length) note(ids, at, at + text.length - 1, false);
      parts.push(text);
      at += text.length;
      return;
    }
    if ($isDecoratorNode(node)) {
      const own = isCommentable(node) ? node.getCommentIds() : [];
      note(ids, at, at, false);
      note(own.filter((id) => !ids.includes(id)), at, at, true);
      if (own.length && isCommentable(node)) node.setCommentIds([]);
      parts.push(BLOCK_CHAR);
      at += 1;
      return;
    }
    if (!$isElementNode(node)) return;
    let inner = ids;
    if (isMark(node)) {
      marks.push(node);
      inner = [...ids, ...node.getIDs().filter((id) => !ids.includes(id))];
    }
    for (const child of node.getChildren()) visit(child, inner);
  };
  visit($getRoot(), []);
  for (const mark of marks) {
    for (const child of mark.getChildren()) mark.insertBefore(child);
    mark.remove();
  }
  return { ranges, text: parts.join('') };
}

/** What importBody throws, writing nothing, for a body whose nodes alone would pass the structure guard. */
export const IMPORT_STRUCTS_PAST = 'import-structs-past';

/** Every node under the root. */
function $nodesUnderRoot(): number {
  let count = 0;
  const stack: LexicalNode[] = [...$getRoot().getChildren()];
  for (let node = stack.pop(); node; node = stack.pop()) {
    count += 1;
    if ($isElementNode(node)) for (const child of node.getChildren()) stack.push(child);
  }
  return count;
}

/**
 * Replaces the body with `markdown` through the one converter (A§12), which imports with no selection (SP2). With a
 * comments sidecar, its markers become recorded ranges (moss's `$processCommentMarkers`, then unwrapped); without
 * one, markers are dropped. Throws IMPORT_BUDGET_SPENT, writing nothing, for markdown that spends the converter's
 * whole work budget, and IMPORT_STRUCTS_PAST for one whose nodes would pass `structs` (every node is at least two
 * structs, its type and its `__type`, A§10.11), before the binding writes them: the mirror of a note far past the
 * guard would not fit the heap.
 */
export function importBody(
  live: Y.Doc, markdown: string, admit?: Admit, frontmatter?: string, comments?: Record<string, unknown>, structs = Infinity,
): ImportedMarks {
  let marks: ImportedMarks = { ranges: new Map(), text: '' };
  serverWrite(live, SERVER_IMPORT, (doc) => {
    refusingSpentImports(() => $importNoteBody(markdown, { comments: (comments ?? {}) as never }));
    marks = $stripCommentMarks();
    if (2 * $nodesUnderRoot() > structs) throw new Error(IMPORT_STRUCTS_PAST);
    if (frontmatter !== undefined) {
      importFrontmatter(doc, frontmatter, SERVER_IMPORT);
    }
  }, admit);
  return marks;
}

/**
 * The comment ranges `markdown`'s `%%m:` markers name for the ids in `comments`, read as an import reads them: on the
 * converter's editor with the transforms a mirror runs on imports, bound to no doc, so nothing is replicated. What a
 * push's new comments are anchored from, on the text the push landed (comments.md §13).
 */
export function readMarks(markdown: string, comments: Record<string, unknown>): ImportedMarks {
  const editor = createConverterEditor();
  const stopLists = registerList(editor);
  const stopWhitespace = editor.registerNodeTransform(TextNode, $normalizeFormatWhitespace);
  let marks: ImportedMarks = { ranges: new Map(), text: '' };
  try {
    editor.update(() => {
      refusingSpentImports(() => $importNoteBody(markdown, { comments: comments as never }));
    }, { discrete: true });
    // The transforms ran as the import committed; the marks are read from the tree they left.
    editor.update(() => {
      marks = $stripCommentMarks();
    }, { discrete: true });
  } finally {
    stopWhitespace();
    stopLists();
  }
  return marks;
}

/** An anchored thread's first and last unit in the doc's text-mode order, and whether it is on one decorator. */
export interface MarkSpan {
  id: string;
  first: number;
  last: number;
  block: boolean;
}

/**
 * Puts each span's comment back in the tree as moss holds one: every run of text the same threads cover in one
 * MarkNode with their ids, and a block span's ids on its decorator. A decorator in a table cell is never marked: moss's
 * import splits the table around such a marker. False when the tree's units are not `expected` (the doc's unit text).
 */
function $markSpans(spans: readonly MarkSpan[], expected: string): boolean {
  const texts: { node: TextNode; at: number }[] = [];
  const decorators: { node: LexicalNode; at: number }[] = [];
  const parts: string[] = [];
  let at = 0;
  const visit = (node: LexicalNode) => {
    if ($isTextNode(node)) {
      const text = node.getTextContent();
      if (text.length) texts.push({ node, at });
      parts.push(text);
      at += text.length;
      return;
    }
    if ($isDecoratorNode(node)) {
      decorators.push({ node, at });
      parts.push(BLOCK_CHAR);
      at += 1;
      return;
    }
    if ($isElementNode(node)) for (const child of node.getChildren()) visit(child);
  };
  visit($getRoot());
  if (parts.join('') !== expected) return false;
  const inText = spans.filter((span) => !span.block);
  const covering = (from: number, to: number) => inText.filter((span) => span.first <= from && span.last >= to).map((span) => span.id);
  const wrap = (node: LexicalNode, ids: string[]) => {
    const before = node.getPreviousSibling();
    if ($isMarkNode(before) && before.getIDs().join(',') === ids.join(',')) {
      before.append(node);
      return;
    }
    const mark = $createMarkNode(ids);
    node.insertBefore(mark);
    mark.append(node);
  };
  const runs: { node: LexicalNode; at: number; size: number }[] = [];
  for (const { node, at: start } of texts) {
    const end = start + node.getTextContentSize();
    const touching = inText.filter((span) => span.first < end && span.last >= start);
    if (!touching.length) continue;
    const cuts = new Set<number>();
    for (const span of touching) {
      if (span.first > start) cuts.add(span.first - start);
      if (span.last + 1 < end) cuts.add(span.last + 1 - start);
    }
    const pieces = cuts.size ? node.splitText(...[...cuts].sort((a, b) => a - b)) : [node];
    let off = start;
    for (const piece of pieces) {
      runs.push({ node: piece, at: off, size: piece.getTextContentSize() });
      off += piece.getTextContentSize();
    }
  }
  for (const { node, at: unit } of decorators) {
    const own = spans.filter((span) => span.block && span.first === unit).map((span) => span.id);
    if (!own.length || !isCommentable(node) || node.getParents().some((parent) => parent.getType() === 'tablecell')) continue;
    node.setCommentIds([...node.getCommentIds(), ...own]);
  }
  for (const run of runs.sort((a, b) => a.at - b.at)) {
    const ids = covering(run.at, run.at + run.size - 1);
    if (ids.length) wrap(run.node, ids);
  }
  return true;
}

/**
 * The `.md` file with moss's `%%m:` markers around each span, as moss itself saves a note with comments: what a sync
 * that keeps moss's own files writes (comments.md §13). Read from a view as any export is, so the doc is unchanged.
 * Null when the tree's units do not line up with the doc's.
 */
export function exportMarkedMarkdown(live: Y.Doc, spans: readonly MarkSpan[], noteId = live.guid): string | null {
  if (!spans.length) return exportDocMarkdown(live, noteId);
  const expected = unitText(live);
  const read = (view: View): string | null => {
    try {
      let aligned = false;
      view.editor.update(() => {
        $stripCommentMarks();
        aligned = $markSpans(spans, expected);
        $recomputeExportFormulas(noteId);
      }, { discrete: true });
      return aligned ? composeFrontmatter(readField(live, 'frontmatter'), exportMarkdown(view.editor)) : null;
    } finally {
      view.dispose();
    }
  };
  if (clientEditorReads(live)) return read(mirrorOf(live));
  return refusingWrites(live, () => read(viewOf(live)));
}

/** An export that read a doc in place changed it; no listener or observer of the doc heard the change. */
export class ExportWroteError extends Error {
  constructor(options?: ErrorOptions) {
    super('an export wrote to the doc it read in place', options);
    this.name = 'ExportWroteError';
  }
}

type Listeners = Map<string, Set<(...args: unknown[]) => void>>;

/** Whether a transaction changed its doc: what Yjs would encode as an update. */
const changes = (transaction: Y.Transaction) =>
  transaction.deleteSet.clients.size > 0 || [...transaction.afterState].some(([client, clock]) => (transaction.beforeState.get(client) ?? 0) !== clock);

/**
 * Runs `read` with every listener of `live` set aside (the DocDO's persistence, y-partyserver's broadcast and save, the
 * payload settle, the name index), so none acts on a write made meanwhile. Such a write throws as its transaction's
 * observers are about to run, so no type observer runs either, and Yjs still finishes the transaction's cleanup. The
 * read then fails with ExportWroteError on every exit, even one that swallowed the throw or failed for its own reason.
 */
function refusingWrites<T>(live: Y.Doc, read: () => T): T {
  const owner = live as unknown as { _observers: Listeners };
  const held = owner._observers;
  let wrote = false;
  const refuse = (transaction: Y.Transaction) => {
    if (!changes(transaction)) return;
    wrote = true;
    throw new ExportWroteError();
  };
  owner._observers = new Map([['beforeObserverCalls', new Set([refuse as (...args: unknown[]) => void])]]);
  let result: { value: T } | null = null;
  let failure: unknown = undefined;
  try {
    result = { value: read() };
  } catch (error) {
    failure = error;
  } finally {
    const during = owner._observers;
    owner._observers = held;
    // A listener added meanwhile stays.
    for (const [name, listeners] of during) {
      for (const listener of listeners) {
        if (listener === refuse) continue;
        if (!held.has(name)) held.set(name, new Set());
        held.get(name)!.add(listener);
      }
    }
  }
  // The refusal wins over the read's own result or failure.
  if (wrote) throw failure instanceof ExportWroteError ? failure : new ExportWroteError({ cause: failure });
  if (!result) throw failure;
  return result.value;
}

interface View {
  editor: LexicalEditor;
  dispose: () => void;
}

/**
 * A headless editor that reads `live` itself, for an export: its binding keeps its own map from `live`'s types to its
 * collab nodes (the patched @lexical/yjs), so the export holds the note once plus its Lexical tree and leaves `live`
 * as it was. Nothing writes Lexical's changes back (no update listener), so the formula recompute stays in the editor;
 * payloads load from the named ones into docs of the view's own. Hydrates as a binding hears a whole state applied: one
 * event on the root.
 */
function viewOf(live: Y.Doc): View {
  const source = payloadSourceOf(live);
  const payloads = new PayloadDocs((id) => source.read(id), (id) => source.has(id));
  const editor = createConverterEditor();
  const stopLists = registerList(editor);
  const stopWhitespace = editor.registerNodeTransform(TextNode, $normalizeFormatWhitespace);
  const binding = bindingOf(editor, live, true);
  const stopRegisters = bindRegisters(editor, live, { serializedImports: true, payloads });
  const dispose = () => {
    stopRegisters();
    stopWhitespace();
    stopLists();
    payloads.destroy();
  };
  try {
    const root = binding.root;
    const keys = new Set(Object.keys(root._xmlText.getAttributes()));
    if (root._xmlText.length > 0 || keys.size > 0) {
      editor.update(() => {
        if (keys.size > 0) root.syncPropertiesFromYjs(binding, keys);
        if (root._xmlText.length > 0) {
          root.applyChildrenYjsDelta(binding, root._xmlText.toDelta());
          root.syncChildrenFromYjs(binding);
        }
        $addUpdateTag(SKIP_SCROLL_INTO_VIEW_TAG);
      }, { discrete: true, skipTransforms: true, tag: COLLABORATION_TAG });
      // As the binding's own commit callback does for a root left empty.
      if (root.isEmpty()) {
        editor.update(() => {
          if ($getRoot().getChildrenSize() === 0) $getRoot().append($createParagraphNode());
        }, { discrete: true });
      }
    }
    hydrateSheetWidths(editor, binding);
  } catch (error) {
    dispose();
    throw error;
  }
  return { editor, dispose };
}

/** Whether the editor's committed tree holds a node of one of `types`. */
function holds(editor: LexicalEditor, types: ReadonlySet<string>): boolean {
  for (const node of editor.getEditorState()._nodeMap.values()) if (types.has(node.__type)) return true;
  return false;
}

const FORMULAS = new Set(['formula']);
const MARKS = new Set(['mark']);

/**
 * The `.md` file (A§12): the frontmatter block in its fences, then the body through the one converter. A doc no client
 * editor reads (the DocDO's) is read in place, never through a second whole copy; an update emitted on it meanwhile is
 * refused before any listener persists or broadcasts it, and the export throws ExportWroteError. A doc a client editor
 * reads is exported from a copy, as that editor owns it.
 */
export function exportDocMarkdown(live: Y.Doc, noteId = live.guid): string {
  if (clientEditorReads(live)) return exportFrom(mirrorOf(live), live, noteId);
  return refusingWrites(live, () => exportFrom(viewOf(live), live, noteId));
}

function exportFrom(view: View, live: Y.Doc, noteId: string): string {
  try {
    mark('export: hydrated');
    // An update clones the editor state's node map; a note without formulas or marks has nothing to change.
    // Defense in depth: comments are never in the tree, but a mark a client wrote must not reach a file.
    if (holds(view.editor, MARKS)) view.editor.update(() => void $stripCommentMarks(), { discrete: true });
    if (holds(view.editor, FORMULAS)) view.editor.update(() => $recomputeExportFormulas(noteId), { discrete: true });
    const markdown = composeFrontmatter(readField(live, 'frontmatter'), withSheetWidths(isSheetPage(readFrontmatter(live)), () => exportMarkdown(view.editor)));
    mark('export: exported');
    return markdown;
  } finally {
    view.dispose();
  }
}

/** A mirror's `.md` file, its frontmatter included. It edits the mirror's tree, so take any diff first. */
export function exportMirror(mirror: Mirror, noteId: string): string {
  mirror.editor.update(() => {
    // Defense in depth: comments are never in the tree, but a mark a client wrote must not reach a file.
    $stripCommentMarks();
    $recomputeExportFormulas(noteId);
  }, { discrete: true });
  return composeFrontmatter(readField(mirror.doc, 'frontmatter'), withSheetWidths(isSheetPage(readFrontmatter(mirror.doc)), () => exportMarkdown(mirror.editor)));
}
