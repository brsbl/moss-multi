// One doc's comments as the client sees them (docs/design/comments.md §2, §6): the `c:` and `a:` records the DocDO
// writes under R, read from `Y.Map('comments')`, plus two local layers that never reach the doc:
// - the frame engine's overlay: the same pure §5.2 engine the DocDO runs, read-only, on every applied transaction,
//   so an anchor follows a bold or an Enter in the same frame instead of waiting for the server's re-mint;
// - pending comments, keyed by the id the composer proposed, shown until the server's record arrives.
import { AnchorEngine, type Anchor } from '@moss-multi/core/anchor-frame';
import { fromBase64 } from '@moss-multi/core/tree-anchor';
import * as Y from 'yjs';

export type CommentSource = 'user' | 'agent' | 'external';

/** The `c:<id>` record (A§13). */
export interface CommentRecord {
  author: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  /** The DocDO's write order, which orders records within one second. */
  seq?: number;
  source: CommentSource;
  parentId?: string;
  resolvedAt?: number;
  resolvedBy?: CommentSource;
  reactions?: Record<string, string[]>;
}

const itemOf = (value: string): Y.ID | null => {
  try {
    return value ? Y.decodeRelativePosition(fromBase64(value)).item : null;
  } catch {
    return null;
  }
};

/** The live item a position names, or null when the doc lacks it or it is deleted. */
export function liveItem(doc: Y.Doc, value: string): Y.Item | null {
  const id = itemOf(value);
  if (!id || id.clock >= Y.getState(doc.store, id.client)) return null;
  const item = Y.getItem(doc.store, id);
  return item instanceof Y.Item && !item.deleted ? item : null;
}

const isLive = (doc: Y.Doc, anchor: Anchor) => liveItem(doc, anchor.start) !== null && liveItem(doc, anchor.end) !== null;

export class CommentsModel {
  readonly #records = new Map<string, CommentRecord>();
  readonly #anchors = new Map<string, Anchor>();
  readonly #pending = new Map<string, { record: CommentRecord; anchor?: Anchor }>();
  /** Promoted root id → the root it took over from, as this tab saw the promotion arrive (comments.md §12). */
  readonly #promotedFrom = new Map<string, string>();
  readonly #listeners = new Set<() => void>();
  readonly #engine: AnchorEngine;
  readonly #map: Y.Map<unknown>;

  constructor(readonly doc: Y.Doc) {
    this.#map = doc.getMap('comments');
    this.#engine = new AnchorEngine(doc);
    for (const [key, value] of this.#map) this.#take(key, value, true);
    this.#map.observe(this.#onMap);
    doc.on('afterTransaction', this.#onTransaction);
    doc.on('destroy', () => this.dispose());
  }

  dispose(): void {
    this.#map.unobserve(this.#onMap);
    this.doc.off('afterTransaction', this.#onTransaction);
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Every comment, the server's and the pending ones. */
  records(): Map<string, CommentRecord> {
    const all = new Map(this.#records);
    for (const [id, { record }] of this.#pending) if (!all.has(id)) all.set(id, record);
    return all;
  }

  record(id: string): CommentRecord | undefined {
    return this.#records.get(id) ?? this.#pending.get(id)?.record;
  }

  /** The anchor a root paints from: the overlay over the server's record, or the pending one. */
  anchor(id: string): Anchor | undefined {
    return this.#anchors.get(id) ?? this.#pending.get(id)?.anchor;
  }

  /** The root that `id` took over from when a root delete promoted it, if this tab saw that delete arrive. */
  promotedFrom(id: string): string | undefined {
    return this.#promotedFrom.get(id);
  }

  /** Roots that have an anchor record, anchored or detached. */
  anchoredRoots(): string[] {
    const ids = new Set(this.#anchors.keys());
    for (const [id, entry] of this.#pending) if (entry.anchor) ids.add(id);
    return [...ids];
  }

  /**
   * Comments this tab's edits moved off the place the server's record names, onto live text: the server re-mints
   * them only when it sees the edit that moved them, so a large paste names them with its held-back deletes (T4.W).
   */
  moves(): [id: string, start: string, end: string][] {
    const out: [string, string, string][] = [];
    for (const [id, shown] of this.#anchors) {
      const stored = this.#map.get(`a:${id}`) as Anchor | undefined;
      if (shown.status !== 'anchored' || !stored || (stored.start === shown.start && stored.end === shown.end)) continue;
      if (isLive(this.doc, shown)) out.push([id, shown.start, shown.end]);
    }
    return out;
  }

  addPending(id: string, record: CommentRecord, anchor?: Anchor): void {
    this.#pending.set(id, { record, ...(anchor ? { anchor } : {}) });
    this.#changed();
  }

  dropPending(id: string): void {
    if (this.#pending.delete(id)) this.#changed();
  }

  #take(key: string, value: unknown, loading = false): void {
    const id = key.slice(2);
    if (key.startsWith('c:')) {
      if (value && typeof value === 'object') {
        this.#records.set(id, value as CommentRecord);
        this.#pending.delete(id);
      } else {
        this.#records.delete(id);
      }
      return;
    }
    if (!key.startsWith('a:')) return;
    if (!value || typeof value !== 'object') {
      this.#anchors.delete(id);
      this.#engine.set(id, undefined);
      return;
    }
    const anchor = value as Anchor;
    const shown = this.#anchors.get(id);
    // A record for an older frame can arrive after this tab applied a newer one that moved the anchor again; the
    // overlay already holds the newer place, and the server's record for that frame follows.
    if (!loading && anchor.status === 'anchored' && !isLive(this.doc, anchor) && shown?.status === 'anchored' && isLive(this.doc, shown)) return;
    this.#anchors.set(id, anchor);
    this.#engine.set(id, anchor);
  }

  readonly #onMap = (event: Y.YMapEvent<unknown>): void => {
    this.#notePromotions(event);
    for (const key of event.keysChanged) this.#take(key, this.#map.get(key));
    this.#changed();
  };

  /**
   * A root delete promotes the oldest reply in one write (comments.md §12): the root's records go, and the reply loses
   * its parentId and takes the root's anchor. A reply this tab already had names the root it leaves. One this tab never
   * saw (the reply and the delete arrived together) is known by how R wrote it (`#promotedWrite`) and by its anchor,
   * only when the match is unique both ways: one removed root for the new root, one such new root for the removed root.
   * Otherwise nothing is named, and nothing typed in either thread is carried into another.
   */
  #notePromotions(event: Y.YMapEvent<unknown>): void {
    const changes = event.changes.keys;
    const removed = new Map<string, Anchor | undefined>();
    for (const [key, change] of changes) {
      if (key.startsWith('c:') && change.action === 'delete') removed.set(key.slice(2), changes.get(`a:${key.slice(2)}`)?.oldValue as Anchor | undefined);
    }
    if (removed.size === 0) return;
    const sameAnchor = (a: Anchor | undefined, b: Anchor | undefined) => !!a && !!b && a.kind === b.kind && a.start === b.start && a.end === b.end;
    const known = new Set<string>();
    const matches = new Map<string, string[]>();
    for (const [key, change] of changes) {
      if (!key.startsWith('c:') || change.action === 'delete') continue;
      const id = key.slice(2);
      const record = this.#map.get(key) as CommentRecord | undefined;
      if (!record || record.parentId !== undefined) continue;
      const before = change.oldValue as CommentRecord | undefined;
      if (before?.parentId !== undefined) {
        if (removed.has(before.parentId)) {
          this.#promotedFrom.set(id, before.parentId);
          known.add(before.parentId);
        }
        continue;
      }
      if (change.action !== 'add' || !this.#promotedWrite(id)) continue;
      const anchor = this.#map.get(`a:${id}`) as Anchor | undefined;
      matches.set(id, [...removed].filter(([, was]) => sameAnchor(anchor, was)).map(([from]) => from));
    }
    for (const [id, froms] of matches) {
      const from = froms.length === 1 ? froms[0]! : undefined;
      if (from === undefined || known.has(from)) continue;
      if ([...matches.values()].filter((other) => other.includes(from)).length === 1) this.#promotedFrom.set(id, from);
    }
  }

  /**
   * Whether `id`'s anchor was first written by a promotion. R writes a promoted reply's record and then its anchor in
   * one write (comments.md §12), so the write just before that anchor's first is a rewrite of the record. A new thread
   * writes its record for the first time just before its anchor, whatever is written to either afterwards.
   */
  #promotedWrite(id: string): boolean {
    const entries = (this.#map as unknown as { _map: Map<string, Y.Item> })._map;
    const first = (item: Y.Item | undefined): Y.Item | undefined => {
      while (item?.left) item = item.left;
      return item;
    };
    const anchor = first(entries.get(`a:${id}`));
    const record = first(entries.get(`c:${id}`));
    if (!anchor || !record || record.id.client !== anchor.id.client || anchor.id.clock - 1 <= record.id.clock) return false;
    const before = Y.getItem(this.doc.store, Y.createID(anchor.id.client, anchor.id.clock - 1));
    return before instanceof Y.Item && before.parent === this.#map && before.parentSub === `c:${id}`;
  }

  readonly #onTransaction = (txn: Y.Transaction): void => {
    // The first sync builds the whole doc in one transaction; there is nothing to follow yet.
    if (txn.beforeState.size === 0 || this.#anchors.size === 0) return;
    let changes: Map<string, Anchor>;
    try {
      changes = this.#engine.frame(txn);
    } catch {
      // The server's record still arrives; the overlay only saves a frame.
      return;
    }
    if (changes.size === 0) return;
    for (const [id, anchor] of changes) {
      this.#anchors.set(id, anchor);
      this.#engine.set(id, anchor);
    }
    this.#changed();
  };

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }
}

const models = new WeakMap<Y.Doc, CommentsModel>();

/** The doc's model, when this tab made one. */
export const existingModel = (doc: Y.Doc): CommentsModel | undefined => models.get(doc);

/** The one model of a doc in this tab, shared by every pane and painter of it. */
export function modelFor(doc: Y.Doc): CommentsModel {
  let model = models.get(doc);
  if (!model) {
    model = new CommentsModel(doc);
    models.set(doc, model);
  }
  return model;
}
