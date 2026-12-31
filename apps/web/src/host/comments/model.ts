// One doc's comments as the client sees them (docs/design/comments.md §2, §6): the `c:` and `a:` records the DocDO
// writes under R, read from `Y.Map('comments')`, plus two local layers that never reach the doc:
// - the frame engine's overlay: the same pure §5.2 engine the DocDO runs, read-only, on every applied transaction,
//   so an anchor follows a bold or an Enter in the same frame instead of waiting for the server's re-mint;
// - pending comments, keyed by the id the composer proposed, shown until the server's record arrives.
import { AnchorEngine, itemPosition, removedPicture, type Anchor } from '@moss-multi/core/anchor-frame';
import { pictureOf } from '@moss-multi/core/picture-comment';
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
  /** A root on part of a picture (comments.md §15): the part, and a key of the picture it was drawn on. */
  area?: { x: number; y: number; w: number; h: number; picture: string };
  /** A root on a picture: its alt text or file name when commented on (comments.md §15). */
  pictureLabel?: string;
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

const sameItem = (value: string, id: Y.ID): boolean => {
  const at = itemOf(value);
  return !!at && at.client === id.client && at.clock === id.clock;
};

const isLive = (doc: Y.Doc, anchor: Anchor) => liveItem(doc, anchor.start) !== null && liveItem(doc, anchor.end) !== null;

/** The doc session's sender of a model's follows (comments.md §15), told when there are new ones. */
const followSenders = new WeakMap<Y.Doc, () => void>();
export function setFollowSender(doc: Y.Doc, send: (() => void) | null): void {
  if (send) followSenders.set(doc, send);
  else followSenders.delete(doc);
}

/**
 * A cut of this tab's (comments.md §15): the id it put on the clipboard, and the pictures it took, each with its
 * comments and the place each one's anchor named it at.
 */
interface Cut { token: string | null; pictures: { src: string; comments: [id: string, at: string][] }[] | null }

/** The pictures `txn` removed (`placed` false) or put in, in reading order: one walk of the note. */
function picturesIn(doc: Y.Doc, txn: Y.Transaction, placed: boolean): { item: Y.Item; src: string }[] {
  const out: { item: Y.Item; src: string }[] = [];
  const visit = (type: Y.AbstractType<unknown>): void => {
    for (let at = type._start; at; at = at.right) {
      if (!(at.content instanceof Y.ContentType)) continue;
      const src = !placed ? (Y.isDeleted(txn.deleteSet, at.id) ? removedPicture(at) : null)
        : !at.deleted && at.id.clock >= (txn.beforeState.get(at.id.client) ?? 0) ? pictureOf(at.content.type)?.src : null;
      if (src) out.push({ item: at, src });
      visit(at.content.type);
    }
  };
  visit(doc.get('root', Y.XmlText) as unknown as Y.AbstractType<unknown>);
  return out;
}

export class CommentsModel {
  readonly #records = new Map<string, CommentRecord>();
  readonly #anchors = new Map<string, Anchor>();
  readonly #pending = new Map<string, { record: CommentRecord; anchor?: Anchor }>();
  readonly #listeners = new Set<() => void>();
  readonly #engine: AnchorEngine;
  readonly #map: Y.Map<unknown>;
  /** This tab's last cut, until a paste puts it back; the cut a paste is putting back, until its write. */
  #cut: Cut | null = null;
  #pasting: Cut | null = null;
  /**
   * Comments to follow the pictures a paste put back, by id: the new picture's position and the removed one's, until
   * the server moves them.
   */
  readonly follows = new Map<string, [position: string, removed: string]>();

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
    for (const key of event.keysChanged) {
      const value = this.#map.get(key);
      this.#take(key, value);
      // Attached anywhere, or deleted: nothing more to ask; a cut so undone is no longer one to paste back.
      if (!value || (value as Anchor).status === 'anchored') {
        this.follows.delete(key.slice(2));
        if (this.#cut?.pictures?.some(({ comments }) => comments.some(([id]) => id === key.slice(2)))) this.#cut = null;
      }
    }
    this.#changed();
  };

  /** She is cutting: this tab's next write is the cut. Then the cut put `token`, its own id, on the clipboard. */
  cutting(token?: string): void {
    if (token === undefined) this.#cut = { token: null, pictures: null };
    else if (this.#cut) this.#cut.token = token;
  }

  /** A paste of the cut `token` names: true when it puts back this tab's last cut, which only the first paste does. */
  pasting(token: string): boolean {
    const cut = this.#cut;
    if (!cut?.pictures?.length || cut.token !== token) return false;
    this.#cut = null;
    this.#pasting = cut;
    return true;
  }

  /**
   * A cut's write: the pictures it took and the comments on each. A paste's: when it put back as many pictures with
   * the same sources in the same order, each one's comments are to follow it (comments.md §15); else nothing moves.
   */
  #cutOrPaste(txn: Y.Transaction): void {
    const pasted = this.#pasting;
    this.#pasting = null;
    if (pasted) {
      const placed = picturesIn(this.doc, txn, true);
      if (placed.length !== pasted.pictures!.length || placed.some(({ src }, i) => src !== pasted.pictures![i]!.src)) return;
      placed.forEach(({ item }, i) => { for (const [id, at] of pasted.pictures![i]!.comments) this.follows.set(id, [itemPosition(item.id), at]); });
      // Once the paste's own write is on its way: the session asks only after the DocDO acknowledges it, so the
      // pictures it names are there.
      queueMicrotask(() => followSenders.get(this.doc)?.());
      return;
    }
    const cut = this.#cut!;
    cut.pictures = picturesIn(this.doc, txn, false).map(({ item, src }) => ({
      src,
      comments: [...this.#anchors].filter(([id, anchor]) => anchor.kind === 'block' && anchor.status === 'anchored' && !this.#records.get(id)?.parentId
        && sameItem(anchor.start, item.id)).map(([id, anchor]) => [id, anchor.start]),
    }));
  }

  readonly #onTransaction = (txn: Y.Transaction): void => {
    // The first sync builds the whole doc in one transaction; there is nothing to follow yet.
    if (txn.beforeState.size === 0) return;
    if (txn.local && (this.#pasting || this.#cut?.pictures === null)) this.#cutOrPaste(txn);
    if (this.#anchors.size === 0) return;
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
