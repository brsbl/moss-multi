// What a version holds and how it comes back (A§14): the body as its markdown export and Lexical JSON, the title,
// the frontmatter, every payload the body names and the comments map; restore is a server write through T6.1's
// reconcile that keeps the Yjs identity of what is unchanged and is refused unless its export equals the version's.
import { $getRoot, $isDecoratorNode, $isElementNode, type LexicalNode, type SerializedEditorState, type SerializedLexicalNode } from 'lexical';
import * as Y from 'yjs';
import type { Anchor } from '@moss-multi/core/anchor-frame';
import { idKey, ordinalsOf, unitsAt, unitText } from '@moss-multi/core/comment-units';
import { readField } from '@moss-multi/core/doc-fields';
import { importFrontmatter } from '@moss-multi/core/frontmatter';
import { decodeRelPos } from '@moss-multi/core/tree-anchor';
import { isPayloadType, payloadMap, payloadText } from '../payload-docs.ts';
import { itemIdOf, reconcileBody, ReconcileRefused, type BlockIds } from '../reconcile.ts';
import type { Binding } from '@lexical/yjs';
import { registerPayloads } from '../registers.ts';
import { keepsInserts, namedPayloads, shownAfter, StaleBase, stateAt, type DecodedBase } from '../restore-base.ts';
import { exportMirror, mirrorOf, payloadSourceOf, type Admit, type MirrorBase } from '../server-doc.ts';
import { writeTitle } from '../server-title.ts';

/** PROBE (T9.64; never merged): restores by item can be switched off, and their fallback counted. */
export const RESTORE_IDENTITY = { off: false, noFallback: false, fellBack: 0, capture: true };

/** One payload's value: a text payload's text, or a compound payload's keys. */
export type PayloadValue = { text: string } | { map: Record<string, unknown> };

export interface VersionContent {
  title: string;
  frontmatter: string;
  markdown: string;
  /** The body as `{root}`: each node's JSON, payload nodes with their payload id. */
  lexical: string;
  /** Each payload the body names, by id, as JSON. */
  payloads: string;
  /** Y.Map('comments') as JSON. */
  comments: string;
  /** Each anchored comment's units in the body, as JSON AnchorSpans: what restore re-anchors a detached comment on. */
  anchors: string;
}

/** A comment's span in the body's text-mode units: first and last ordinal, its kind, and the units' text. */
export type AnchorSpans = Record<string, [first: number, last: number, kind: Anchor['kind'], text: string]>;

/** Each version span as the items the restore wrote for it: its first and last unit's ids, its kind and its text. */
export type RestoredSpans = Record<string, [start: Y.ID, end: Y.ID, kind: Anchor['kind'], text: string]>;

function parseSpans(json: string): AnchorSpans {
  try {
    const spans = JSON.parse(json) as unknown;
    return spans && typeof spans === 'object' ? spans as AnchorSpans : {};
  } catch {
    return {};
  }
}

/**
 * The items `spans` name in the reconciled mirror, which holds the version's units at the version's ordinals before
 * anything typed after the base merges in. A span whose units there do not read as its text is left out.
 */
function restoredSpans(doc: Y.Doc, spans: AnchorSpans): RestoredSpans {
  const valid = Object.entries(spans).filter(([, span]) => Array.isArray(span) && Number.isInteger(span[0]) && Number.isInteger(span[1])
    && span[0] <= span[1] && typeof span[3] === 'string');
  if (!valid.length) return {};
  const text = unitText(doc);
  const fits = valid.filter(([, [first, last, , quote]]) => text.slice(first, last + 1) === quote);
  const units = unitsAt(doc, fits.flatMap(([, [first, last]]) => [first, last]));
  const out: RestoredSpans = {};
  for (const [id, [first, last, kind, quote]] of fits) {
    const s = units.get(first);
    const e = units.get(last);
    if (!s || !e) continue;
    out[id] = [{ client: s.item.id.client, clock: s.item.id.clock + s.off }, { client: e.item.id.client, clock: e.item.id.clock + e.off }, kind, quote];
  }
  return out;
}

/** Where each anchored comment sits in `live`'s units, read in one walk. */
function anchorSpans(live: Y.Doc): AnchorSpans {
  const ends: [string, Anchor['kind'], Y.ID, Y.ID][] = [];
  for (const [key, value] of live.getMap<Anchor>('comments')) {
    if (!key.startsWith('a:') || value?.status !== 'anchored') continue;
    try {
      const start = decodeRelPos(value.start).item;
      const end = decodeRelPos(value.end).item;
      if (start && end) ends.push([key.slice(2), value.kind, start, end]);
    } catch {
      // A record whose positions do not decode is not restored.
    }
  }
  if (ends.length === 0) return {};
  const ordinals = ordinalsOf(live, ends.flatMap(([, , start, end]) => [start, end]));
  const text = unitText(live);
  const spans: AnchorSpans = {};
  for (const [id, kind, start, end] of ends) {
    const first = ordinals.get(idKey(start));
    const last = ordinals.get(idKey(end));
    if (first !== undefined && last !== undefined && first <= last) spans[id] = [first, last, kind, text.slice(first, last + 1)];
  }
  return spans;
}

type Serialized = SerializedLexicalNode & { __regId?: string; __yid?: string; children?: Serialized[] };

/**
 * A node as a version stores it: its JSON, each payload node with its payload id, and (T9.64) each block below the
 * root with the id of the Yjs item that holds it, so a restore can pair the block with that item.
 */
function $serialize(node: LexicalNode, binding: Binding): Serialized {
  const json = node.exportJSON() as Serialized;
  const id = (node as { __regId?: unknown }).__regId;
  if (isPayloadType(node.getType()) && typeof id === 'string' && id) json.__regId = id;
  if (RESTORE_IDENTITY.capture && ($isElementNode(node) || $isDecoratorNode(node))) {
    const item = itemIdOf(binding, node);
    if (item) json.__yid = item;
  }
  if ($isElementNode(node)) json.children = node.getChildren().map((child) => $serialize(child, binding));
  return json;
}

/** A version's body without its block ids, and the ids by node (T9.64). */
export function withBlockIds(lexical: string): { state: SerializedEditorState; ids: BlockIds; named: number } {
  const ids: BlockIds = new WeakMap();
  let named = 0;
  const state = JSON.parse(lexical, function (this: object, key: string, value: unknown) {
    if (key === '__regId') return undefined;
    if (key === '__yid') {
      if (typeof value === 'string') {
        ids.set(this, value);
        named += 1;
      }
      return undefined;
    }
    return value;
  }) as SerializedEditorState;
  return { state, ids, named };
}

function payloadIds(node: Serialized, into: Set<string>): Set<string> {
  if (isPayloadType(node.type) && node.__regId) into.add(node.__regId);
  for (const child of node.children ?? []) payloadIds(child, into);
  return into;
}

/** The doc as a version holds it. Synchronous, so it is one consistent state. */
export function captureContent(live: Y.Doc, noteId: string): VersionContent {
  const mirror = mirrorOf(live);
  try {
    const root = mirror.editor.read(() => $serialize($getRoot(), mirror.binding));
    const host = registerPayloads(mirror.editor);
    const payloads: Record<string, PayloadValue> = {};
    for (const id of payloadIds(root, new Set())) {
      const held = host?.hold(id);
      if (!held) continue;
      const map = payloadMap(held);
      payloads[id] = map.size ? { map: map.toJSON() } : { text: payloadText(held).toString() };
    }
    return {
      title: live.getText('title').toString(),
      frontmatter: readField(live, 'frontmatter'),
      lexical: JSON.stringify({ root }),
      payloads: JSON.stringify(payloads),
      comments: JSON.stringify(live.getMap('comments').toJSON()),
      anchors: JSON.stringify(anchorSpans(live)),
      markdown: exportMirror(mirror, noteId),
    };
  } finally {
    mirror.dispose();
  }
}

/**
 * Restores `target` as one server write under `origin` through the identity-preserving reconcile (A§14, T6.1), run
 * from `base`, the state the restorer saw: the body and each payload keep the Yjs items of everything the version
 * shares with that state, the title and frontmatter take minimal diffs, and whatever anyone inserted after the base
 * merges in where it was typed. Throws ReconcileRefused (409) when the reconciled base would not export as the
 * version's body, the title would differ, or the result would lose an insert made after the base, with nothing
 * written; StaleBase when the base is not a state of the doc. `admit` runs once that is verified, before anything is
 * written, and throws to refuse: the state cap, or a restore point that could not be stored. Returns the items the
 * restore wrote for each of the version's comment spans, read before the merge can shift its ordinals.
 */
export function restoreContent(live: Y.Doc, origin: unknown, target: VersionContent, admit: Admit, base: DecodedBase): RestoredSpans {
  // A version names each payload node's payload id, which the reconcile pairs by type instead; and (T9.64) each
  // block's item, which the reconcile pairs by.
  const { state, ids, named } = withBlockIds(target.lexical);
  const source = payloadSourceOf(live);
  const note = Y.encodeStateAsUpdate(live);
  const from: MirrorBase = {
    state: stateAt(note, base.note),
    payload: (id) => {
      const now = source.read(id);
      const sv = base.payloads.get(id);
      if (now && !sv) throw new StaleBase('the base leaves out a payload');
      return now && sv ? stateAt(now, sv) : now;
    },
  };
  // Every payload the note named at the base needs its base: without it, what was typed in it since is unknown.
  for (const id of namedPayloads(from.state)) if (!base.payloads.has(id) && source.read(id)) throw new StaleBase('the base leaves out a payload');
  const keeping: Admit = (diff, payloads) => {
    if (!keepsInserts(note, diff, base.note, false)) throw new ReconcileRefused('mismatch', 'the restore would remove what was inserted after its base');
    const written = new Map(payloads);
    let named: Set<string> | null = null;
    for (const [id, sv] of base.payloads) {
      const now = source.read(id);
      if (!now) continue;
      const update = written.get(id);
      if (update && !keepsInserts(now, update, sv, true)) throw new ReconcileRefused('mismatch', 'the restore would remove what was inserted after its base');
      // A payload typed in since the base must stay named, or the restore would take the block, and the typing, away.
      if (!shownAfter(now, sv)) continue;
      if (!named) {
        const merged = new Y.Doc();
        Y.applyUpdate(merged, note);
        Y.applyUpdate(merged, diff);
        named = namedPayloads(Y.encodeStateAsUpdate(merged));
        merged.destroy();
      }
      if (!named.has(id)) throw new ReconcileRefused('mismatch', 'the restore would remove a block typed in after its base');
    }
    admit(diff, payloads);
  };
  let restored: RestoredSpans = {};
  const run = (byItem: BlockIds | undefined) => reconcileBody(live, state, origin, keeping, {
    mutate(doc) {
      writeTitle(doc, target.title, origin);
      importFrontmatter(doc, target.frontmatter, origin);
    },
    verify(mirror) {
      if (mirror.doc.getText('title').toString() !== target.title) throw new ReconcileRefused('mismatch', 'the restored title differs from the version');
      restored = restoredSpans(mirror.doc, parseSpans(target.anchors));
    },
  }, from, undefined, byItem);
  if (!named || RESTORE_IDENTITY.off) {
    run(undefined);
    return restored;
  }
  try {
    run(ids);
  } catch (error) {
    // T9.64: a restore by item removes the blocks made since the version. Where someone typed into one of them after
    // the restorer's base, it would be refused: the restore lands as it does without block ids instead, so it is
    // never refused more often than before.
    if (!(error instanceof ReconcileRefused) || error.reason !== 'mismatch' || !/inserted after its base|typed in after its base/.test(error.message) || RESTORE_IDENTITY.noFallback) throw error;
    RESTORE_IDENTITY.fellBack += 1;
    run(undefined);
  }
  return restored;
}
