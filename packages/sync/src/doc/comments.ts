// The DocDO's comments (docs/design/comments.md §3, §4, §13; A§13): the reserved writer R persisted in meta, gate 2b,
// the frame engine's changes flushed through writeComments in the same turn, the create RPC, and marker import.
// Every write to Y.Map('comments') goes through #writer.
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';
import { AnchorEngine, mintAnchor, MAX_QUOTE, OVERLAP_CAP, positionItem, type Anchor, type Unit } from '@moss-multi/core/anchor-frame';
import { idKey, maxCoverage, ordinalsOf, unitsAt, unitText, walkUnits } from '@moss-multi/core/comment-units';
import { BLOCK_CHAR, decodeRelPos, encodeRelPos, findQuote, positionAt, project, toBase64, type TextQuote } from '@moss-multi/core/tree-anchor';
import { pictureCopy, pictureItemAt, pictureOf, pictureOn, pictureRemoved, picturesWithSource } from '@moss-multi/core/picture-comment';
import { CommentsWriter, ENGINE_SKIPPED_ORIGINS, newCommentsClient, type GuardRefusal } from './comments-guard.ts';
import type { DocStore } from './persistence.ts';
import type { ImportedMarks, MarkSpan } from '../server-doc.ts';
import type { LiveComment, PlannedComment } from './comment-merge.ts';
import type { RestoredSpans } from './version-content.ts';
import { COMMENT_TEXT_MAX } from '@moss-multi/protocol/limits';
import { coerceArea, coerceStoredArea, pictureKey, sameArea, type PictureArea, type StoredArea } from '@moss-multi/protocol/picture-area';
import type { DocLimit, PictureFollow } from '@moss-multi/protocol/sync';
import { isRow } from './rows-in-use.ts';

/** A comment's text, in characters (413 past it). */
export { COMMENT_TEXT_MAX };

export const COMMENTS_CLIENT_META = 'commentsClient';
/** Comment and reply records per doc. */
export const COMMENTS_PER_DOC = 2_000;
/** Quote-only searches one sidecar import runs; later position-less entries are dropped. */
export const MAX_IMPORT_SEARCHES = 100;
/**
 * The share of the state cap comment writes may fill. The rest is the typing headroom STATE_CAP_BYTES builds in, so
 * comments, which copy their quote, never leave a doc too full to edit.
 */
export const COMMENT_STATE_SHARE = 0.8;
/** Distinct reaction emoji on one comment (comments.md §12). */
export const REACTIONS_PER_COMMENT = 20;
/** Moss's marker ids: what `%%m:<id>:start%%` can carry. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** An item's header in an update, past its key and value: info, ids, origins, parent; generous. */
const ITEM_OVERHEAD = 48;

/** What one `comments` entry adds to the encoded state: its key and value as Yjs encodes them, plus an item header. */
export function entryBytes(key: string, value: unknown): number {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, key);
  encoding.writeAny(encoder, value as Parameters<typeof encoding.writeAny>[1]);
  return encoding.length(encoder) + ITEM_OVERHEAD;
}

export type CommentSource = 'user' | 'agent' | 'external';

/** The `c:<id>` record (A§13). Times are seconds, as moss expects. */
/**
 * Root-record fields that say where a thread is rather than what one message says: a promoted reply takes them with
 * the root's anchor. `area` is the part of a picture a comment covers and `pictureLabel` the picture it is on
 * (comments.md §15), kept as written even by a server that reads nothing else of them.
 */
const THREAD_PLACE = ['area', 'pictureLabel'] as const;

/** How long a picture's label may be on a record. */
const PICTURE_LABEL_MAX = 200;

/** A picture's alt text, or else the file name of its source, for a detached thread to name it. */
/**
 * Whether the picture a part was drawn on, as the drawing tab names it (its `picture` key), was replaced before the
 * part reached the server: the part would land on a picture its author never saw (comments.md §15). A part that
 * names no picture is taken as drawn on the picture there now.
 */
function replacedSince(value: unknown, src: string): boolean {
  const drawnOn = coerceStoredArea(value)?.picture;
  return drawnOn !== undefined && drawnOn !== pictureKey(src);
}

function pictureLabel(picture: { src: string; alt: string }): string {
  const alt = picture.alt.trim();
  const file = decodeURIComponentSafe(picture.src.split(/[?#]/)[0]!.split('/').pop() ?? '');
  return (alt || file || picture.src).slice(0, PICTURE_LABEL_MAX);
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export interface CommentRecord {
  author: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  /** The DocDO's write order: above every record's when written, so it orders records within one second. */
  seq?: number;
  source: CommentSource;
  parentId?: string;
  resolvedAt?: number;
  resolvedBy?: CommentSource;
  reactions: Record<string, string[]>;
  /** A root on a picture that covers part of it (comments.md §15): the part, and the picture it was drawn on. */
  area?: StoredArea;
  /** A root on a picture: the picture's alt text, or else its file name, when the comment was made; what a detached
   *  thread shows in place of its quote, as the picture is gone (§15). */
  pictureLabel?: string;
}

export interface CommentCreate {
  /** The server principal; never read from the request body. */
  author: string;
  source?: CommentSource;
  id: string;
  text: string;
  parentId?: string;
  /** `picture`: a block comment with no positions goes on the one picture in the note with this source (§15). */
  anchor?: { kind?: Anchor['kind']; start?: string; end?: string; quote?: string | TextQuote; picture?: string };
  /** The part of the picture a root covers (§15); only on a block comment on a picture. */
  area?: unknown;
}

/** A thread delete removes the root and every reply; a comment delete removes one message (comments.md §12). */
export type CommentDeleteScope = 'comment' | 'thread';

export type CommentResult =
  | {
      ok: true;
      id: string;
      quote: string | null;
      /** A reply's thread author, for the Worker's reply notification. */
      rootAuthor?: string;
      /** The reply a root delete promoted to root. */
      promoted?: string;
    }
  /** `limit`: the note limit a 413 `doc-cap` met, when the text or structure one (A§5.1). */
  | { ok: false; status: 400 | 401 | 403 | 404 | 409 | 413 | 503; error: string; limit?: DocLimit };

const refuse = (status: 400 | 403 | 404 | 409 | 413, error: string): CommentResult => ({ ok: false, status, error });
const nowSeconds = () => Math.floor(Date.now() / 1000);
const isSource = (value: unknown): value is CommentSource => value === 'user' || value === 'agent' || value === 'external';

export class DocComments {
  #writer: CommentsWriter;
  #engine: AnchorEngine;
  #pending = new Map<string, Anchor>();
  #seq = 0;
  /** Where the frame being applied moved commented text, by comment id (T4.W). */
  #moves: Map<string, [string, string]> | undefined;

  constructor(
    readonly doc: Y.Doc,
    private readonly store: DocStore,
  ) {
    const stored = Number(store.meta(COMMENTS_CLIENT_META));
    let r = stored;
    if (!Number.isInteger(stored) || stored <= 0 || stored > 0xffffffff) {
      r = newCommentsClient(doc);
      store.setMeta(COMMENTS_CLIENT_META, String(r));
    }
    this.#writer = this.#writerFor(r);
    this.#engine = this.#load();
    for (const [key, value] of doc.getMap<unknown>('comments')) if (key.startsWith('c:')) this.#seq = Math.max(this.#seq, seqOf(value));
    doc.on('afterTransaction', (txn: Y.Transaction) => {
      if (ENGINE_SKIPPED_ORIGINS.has(txn.origin)) return;
      try {
        for (const [id, frame] of this.#engine.frame(txn, this.#moves)) {
          const anchor = this.#noteRemoved(id, frame);
          this.#pending.set(id, anchor);
        }
      } catch (error) {
        // The frame has applied; a forged shape the engine cannot read must not stop it persisting.
        console.error('comment anchor engine failed on a frame', error);
      }
    });
    // A thread gone, or attached again by any write (a follow, a restore): what is remembered of its picture goes.
    const map = doc.getMap<unknown>('comments');
    map.observe((event) => {
      for (const key of event.keysChanged) {
        const id = key.slice(2);
        const value = map.get(key) as Anchor | undefined;
        if (key.startsWith('c:') && value === undefined) this.#forget(id);
        else if (key.startsWith('a:') && value?.status === 'anchored') {
          this.#removed.delete(id);
          if (this.#followed.get(id)?.at !== value.start) this.#followed.delete(id);
        }
      }
    });
  }

  get client(): number {
    return this.#writer.client;
  }

  /**
   * Who removed the picture each detached comment was on, the picture as its anchor named it, and its source, while it
   * stays detached (comments.md §15): held here only, so a comment detached again by any later edit keeps it, and one
   * attached anywhere, or deleted, loses it.
   */
  readonly #removed = new Map<string, { by: string; at: string; src: string }>();
  /**
   * Where each comment a follow moved was lost from before: the picture it followed, and the cut's lost place, so that
   * undoing the paste and then the cut brings it back where it was. Gone with the comment, or once it moves again.
   */
  readonly #followed = new Map<string, { at: string; lost: Anchor['lost'] }>();
  /** Who writes the frame being applied, for its removals. */
  #by: string | null = null;

  /** The writer of the next client frame (its principal and sign-in session), or none. */
  removing(by: string | null): void {
    this.#by = by;
  }

  /**
   * Read before garbage collection, while a picture this frame removed still holds its fields. A comment a follow
   * moved, detached again from the picture it followed, takes back the place the cut lost it from.
   */
  #noteRemoved(id: string, anchor: Anchor): Anchor {
    if (anchor.status === 'anchored') return anchor;
    const before = this.doc.getMap<unknown>('comments').get(`a:${id}`) as Anchor | undefined;
    const followed = this.#followed.get(id);
    if (before?.status !== 'anchored' || before.kind !== 'block') return anchor;
    const src = this.#by ? pictureRemoved(this.doc, before.start) : null;
    if (src) this.#removed.set(id, { by: this.#by!, at: before.start, src });
    if (!followed || before.start !== followed.at || !followed.lost) return anchor;
    this.#followed.delete(id);
    const back: Anchor = { ...anchor, lost: followed.lost };
    this.#engine.set(id, back);
    return back;
  }

  /** Forgets what it remembers of comment `id`'s picture: the comment is gone. */
  #forget(id: string): void {
    this.#removed.delete(id);
    this.#followed.delete(id);
  }

  /** How many comments it remembers a removed or followed picture for (a test's view of the bound). */
  get remembered(): number {
    return this.#removed.size + this.#followed.size;
  }

  /**
   * Puts the roots a picture's removal detached on the pictures its remover's paste put back (comments.md §15), all in
   * one write: each only once, only from `by`, who removed it, only for that very removal (`removed`, the picture as
   * the comment's anchor named it), only while it is still detached and not deleted, and only onto a live picture with
   * the very same source that `own` says `by` put in.
   */
  follow(by: string, follows: readonly PictureFollow[], own: (item: Y.Item) => boolean): void {
    const comments = this.doc.getMap<unknown>('comments');
    const spans: RestoredSpans = {};
    const lost = new Map<string, Anchor['lost']>();
    for (const [id, position, at] of follows) {
      const removed = this.#removed.get(id);
      if (removed?.by !== by || removed.at !== at || this.#pending.has(id)) continue;
      this.#removed.delete(id);
      const record = comments.get(`c:${id}`) as CommentRecord | undefined;
      const item = pictureItemAt(this.doc, position);
      if (!record || record.parentId !== undefined || !item || !own(item)) continue;
      if (pictureOf((item.content as Y.ContentType).type)?.src !== removed.src) continue;
      spans[id] = [item.id, item.id, 'block', BLOCK_CHAR];
      lost.set(id, (comments.get(`a:${id}`) as Anchor | undefined)?.lost);
    }
    this.reanchor(spans);
    for (const [id, was] of lost) {
      const now = comments.get(`a:${id}`) as Anchor | undefined;
      if (now?.status === 'anchored' && was) this.#followed.set(id, { at: now.start, lost: was });
    }
  }

  /** The places the next client frame names for the comments it moved, or none. */
  expectMoves(moves: readonly (readonly [string, string, string])[] | undefined): void {
    this.#moves = moves ? new Map(moves.map(([id, start, end]) => [id, [start, end]])) : undefined;
  }

  /**
   * Before a write that may move blocks: each anchored comment's block as it reads now, and where in it the comment
   * starts and ends, so that `followMoved` can tell a comment carried into another block from one that stayed in its
   * own, and carry a comment whose block moved unchanged.
   */
  blocksOfComments(): MovedBefore {
    const places: MovedBefore['places'] = new Map();
    const anchored: [string, Anchor][] = [];
    for (const [key, value] of this.doc.getMap<Anchor>('comments')) if (key.startsWith('a:') && value?.status === 'anchored') anchored.push([key.slice(2), value]);
    if (!anchored.length) return { places, counts: new Map() };
    const blocks = this.#blocks();
    const ords = this.#ordinals(anchored.map(([, anchor]) => anchor));
    for (const [id, anchor] of anchored) {
      const levels = this.#levelsOf(anchor.start);
      if (!levels.length || levels[0]!.deleted) continue;
      const s = ords.get(unitKeyOf(anchor.start));
      const e = ords.get(unitKeyOf(anchor.end));
      const at = levels.map((item) => {
        const range = blocks.ranges.get(item);
        const same = range && s !== undefined && e !== undefined && range[0] <= s && s <= e && e < range[1];
        return { block: readOf(item), ...(same ? { from: s - range[0], to: e - range[0] } : {}) };
      });
      const picture = pictureOn(this.doc, anchor)?.src;
      places.set(id, { at, ...(picture ? { picture } : {}) });
    }
    return { places, counts: blocks.counts };
  }

  /**
   * After a write that moved blocks, before flush. A comment whose block reads the same, found once in the note before
   * and once after, stays on the same words of that block wherever it went; in a table row that changed, so does one
   * whose cell reads the same, and one on a photo the frame followed to the one picture with its file. Any other
   * comment the write re-placed into a block that does not read as its own detaches: two blocks that swap places look alike to the frame, which
   * maps by the words a gap kept, so only a comment clearly on the same block stays.
   */
  followMoved(before: MovedBefore): void {
    if (!before.places.size) return;
    const after = this.#blocks();
    const anchors = this.doc.getMap<Anchor>('comments');
    const now = new Map<string, Anchor>();
    const wanted = new Map<string, [number, number]>();
    for (const [id, place] of before.places) {
      const anchor = this.#pending.get(id) ?? anchors.get(`a:${id}`);
      if (!anchor) continue;
      now.set(id, anchor);
      for (const level of place.at) {
        const block = level.from === undefined || before.counts.get(level.block) !== 1 || after.counts.get(level.block) !== 1 ? undefined : after.only.get(level.block);
        const range = block && after.ranges.get(block);
        if (range && range[0] + level.to! < range[1]) {
          wanted.set(id, [range[0] + level.from!, range[0] + level.to!]);
          break;
        }
      }
    }
    const ords = this.#ordinals([...wanted.keys()].map((id) => now.get(id)!));
    const units = unitsAt(this.doc, [...wanted.values()].flat());
    for (const [id, anchor] of now) {
      const to = wanted.get(id);
      const first = to && units.get(to[0]);
      const last = to && units.get(to[1]);
      if (to && first && last) {
        const there = anchor.status === 'anchored' && ords.get(unitKeyOf(anchor.start)) === to[0] && ords.get(unitKeyOf(anchor.end)) === to[1];
        if (!there) this.#pending.set(id, mintAnchor(first, last, anchor.kind));
        continue;
      }
      const place = before.places.get(id)!;
      if (place.picture && anchor.status === 'anchored' && pictureOn(this.doc, anchor)?.src === place.picture) continue;
      if (this.#pending.has(id) && anchor.status === 'anchored' && this.#blockText(anchor.start) !== place.at[0]!.block) this.#pending.set(id, { ...anchor, status: 'orphaned' });
    }
  }

  /**
   * The note's blocks, a table's rows and their cells each one too (a row moves as a block does): how many read each
   * way, the one block that reads so, and each block's run of units.
   */
  #blocks(): { counts: Map<string, number>; only: Map<string, Y.Item>; ranges: Map<Y.Item, [number, number]> } {
    const root = this.doc.get('root', Y.XmlText);
    const counts = new Map<string, number>();
    const only = new Map<string, Y.Item>();
    const count = (item: Y.Item) => {
      const text = readOf(item);
      counts.set(text, (counts.get(text) ?? 0) + 1);
      only.set(text, item);
    };
    for (let item = root._start; item; item = item.right) {
      if (item.deleted || !(item.content instanceof Y.ContentType)) continue;
      count(item);
      const type = item.content.type;
      if (!(type instanceof Y.XmlText) || type.getAttribute('__type') !== 'table') continue;
      for (let row = type._start; row; row = row.right) {
        if (row.deleted || !isRow(row)) continue;
        count(row);
        for (let cell = (row.content as Y.ContentType).type._start; cell; cell = cell.right) if (!cell.deleted && cell.content instanceof Y.ContentType) count(cell);
      }
    }
    const ranges = new Map<Y.Item, [number, number]>();
    walkUnits(this.doc, (item, count, ordinal) => {
      for (const top of blocksOf(root, item)) {
        const range = ranges.get(top);
        if (range) range[1] = ordinal + count;
        else ranges.set(top, [ordinal, ordinal + count]);
      }
    });
    return { counts, only, ranges };
  }

  /** The unit ordinals of the anchors' starts and ends, by item key. */
  #ordinals(anchors: readonly Anchor[]): Map<string, number> {
    const ids: Y.ID[] = [];
    for (const anchor of anchors) for (const position of [anchor.start, anchor.end]) {
      const id = positionItem(position);
      if (id) ids.push(id);
    }
    return ordinalsOf(this.doc, ids);
  }

  /** The blocks holding the item a position names (blocksOf). */
  #levelsOf(position: string): Y.Item[] {
    const id = safeItem(position);
    const struct = id && (Y.getItem(this.doc.store, id) as Y.Item | undefined);
    return blocksOf(this.doc.get('root', Y.XmlText), struct instanceof Y.Item ? struct : null);
  }

  /** The block holding the item a position names (its table row when it is in one), as it reads; null when it does not resolve. */
  #blockText(position: string): string | null {
    const item = this.#levelsOf(position)[0];
    if (!item || item.deleted || !(item.content instanceof Y.ContentType)) return null;
    return readOf(item);
  }

  /** Gate 2b (comments.md §3): null admits the frame. */
  check(decoded: ReturnType<typeof Y.decodeUpdate>): GuardRefusal | null {
    return this.#writer.checkDecoded(decoded);
  }

  /** Writes the anchor changes collected since the last flush, in the caller's turn (I8). */
  flush(): void {
    if (!this.#pending.size) return;
    const changes = [...this.#pending];
    this.#pending.clear();
    this.#writer.write((comments) => {
      for (const [id, anchor] of changes) if (comments.has(`a:${id}`)) comments.set(`a:${id}`, anchor);
    });
    for (const [id, anchor] of changes) this.#engine.set(id, anchor);
  }

  /**
   * The create RPC (comments.md §4): a reply, a positioned root, or a quote-only root searched once. `room` is the
   * encoded bytes comment writes may still add; the record and anchor, quote included, must fit (413 doc-cap).
   */
  create(input: CommentCreate, maxRecords = COMMENTS_PER_DOC, room = Number.POSITIVE_INFINITY): CommentResult {
    if (!ID.test(input.id)) return refuse(400, 'bad-id');
    if (typeof input.text !== 'string' || !input.text.trim()) return refuse(400, 'bad-text');
    if (input.text.length > COMMENT_TEXT_MAX) return refuse(413, 'text-too-long');
    const comments = this.doc.getMap<unknown>('comments');
    if (comments.has(`c:${input.id}`) || comments.has(`a:${input.id}`)) return refuse(409, 'exists');
    if (this.#count() >= maxRecords) return refuse(409, 'comment-cap');
    const now = nowSeconds();
    const record: CommentRecord = {
      author: input.author,
      text: input.text,
      createdAt: now,
      updatedAt: now,
      source: isSource(input.source) ? input.source : 'user',
      reactions: {},
      seq: this.#seq + 1,
    };
    const area = input.area === undefined ? undefined : coerceArea(input.area);
    if (area === null || (area && input.parentId !== undefined)) return refuse(400, 'bad-area');
    if (input.parentId !== undefined) {
      const parent = comments.get(`c:${input.parentId}`) as CommentRecord | undefined;
      if (!parent || parent.parentId !== undefined) return refuse(409, 'parent-missing');
      const reply = { ...record, parentId: input.parentId };
      if (entryBytes(`c:${input.id}`, reply) > room) return refuse(413, 'doc-cap');
      this.#writer.write((map) => map.set(`c:${input.id}`, reply));
      this.#seq += 1;
      return { ok: true, id: input.id, quote: null, rootAuthor: parent.author };
    }
    const placed = this.#place(input.anchor);
    if ('error' in placed) return placed.error;
    const anchor = placed.anchor;
    const picture = pictureOn(this.doc, anchor);
    if (area) {
      if (!picture) return refuse(400, 'not-a-picture');
      if (replacedSince(input.area, picture.src)) return refuse(409, 'picture-changed');
      record.area = { ...area, picture: pictureKey(picture.src) };
    }
    if (picture) record.pictureLabel = pictureLabel(picture);
    if (entryBytes(`c:${input.id}`, record) + entryBytes(`a:${input.id}`, anchor) > room) return refuse(413, 'doc-cap');
    this.#writer.write((map) => {
      map.set(`c:${input.id}`, record);
      map.set(`a:${input.id}`, anchor);
    });
    this.#seq += 1;
    this.#engine.set(input.id, anchor);
    return { ok: true, id: input.id, quote: anchor.quote };
  }

  /**
   * Resolves or reopens a thread (comments.md §12): the root carries the state, as moss reads it. Only the `c:` record
   * is rewritten, so a resolve costs one record whatever the thread's length.
   */
  resolve(id: string, resolved: boolean, by: CommentSource): CommentResult {
    if (!ID.test(id)) return refuse(400, 'bad-id');
    const record = this.doc.getMap<unknown>('comments').get(`c:${id}`) as CommentRecord | undefined;
    if (!record) return refuse(404, 'comment-missing');
    if (record.parentId !== undefined) return refuse(409, 'not-a-thread');
    if ((record.resolvedAt !== undefined) === resolved) return { ok: true, id, quote: null };
    const next: CommentRecord = { ...record };
    delete next.resolvedAt;
    delete next.resolvedBy;
    if (resolved) Object.assign(next, { resolvedAt: nowSeconds(), resolvedBy: by });
    this.#writer.write((map) => map.set(`c:${id}`, next));
    return { ok: true, id, quote: null };
  }

  /** Rewrites a comment's text; only its author may (comments.md §12). */
  edit(id: string, actor: string, text: string, room = Number.POSITIVE_INFINITY): CommentResult {
    if (!ID.test(id)) return refuse(400, 'bad-id');
    if (typeof text !== 'string' || !text.trim()) return refuse(400, 'bad-text');
    if (text.length > COMMENT_TEXT_MAX) return refuse(413, 'text-too-long');
    const record = this.#record(id);
    if (!record) return refuse(404, 'comment-missing');
    if (record.author !== actor) return refuse(403, 'not-author');
    if (record.text === text) return { ok: true, id, quote: null };
    const next: CommentRecord = { ...record, text, updatedAt: nowSeconds() };
    if (entryBytes(`c:${id}`, next) - entryBytes(`c:${id}`, record) > room) return refuse(413, 'doc-cap');
    this.#writer.write((map) => map.set(`c:${id}`, next));
    return { ok: true, id, quote: null };
  }

  /**
   * Changes the part of the picture a root covers; only its author may, as with its text (comments.md §15). The area
   * is drawn on the picture as it is now, so a comment marked "picture changed" is current again.
   */
  reshape(id: string, actor: string, value: unknown, room = Number.POSITIVE_INFINITY): CommentResult {
    if (!ID.test(id)) return refuse(400, 'bad-id');
    const area = coerceArea(value);
    if (!area) return refuse(400, 'bad-area');
    const record = this.#record(id);
    if (!record) return refuse(404, 'comment-missing');
    if (record.author !== actor) return refuse(403, 'not-author');
    if (record.parentId !== undefined) return refuse(400, 'bad-area');
    const anchor = this.doc.getMap<unknown>('comments').get(`a:${id}`) as Anchor | undefined;
    const picture = anchor?.status === 'anchored' ? pictureOn(this.doc, anchor) : null;
    if (!picture) return refuse(409, 'not-a-picture');
    if (replacedSince(value, picture.src)) return refuse(409, 'picture-changed');
    // The same part again changes nothing, and leaves a replaced picture's mark: only a real reshape redraws it.
    if (sameArea(area, coerceStoredArea(record.area))) return { ok: true, id, quote: null };
    const next: CommentRecord = { ...record, area: { ...area, picture: pictureKey(picture.src) }, updatedAt: nowSeconds() };
    if (entryBytes(`c:${id}`, next) - entryBytes(`c:${id}`, record) > room) return refuse(413, 'doc-cap');
    this.#writer.write((map) => map.set(`c:${id}`, next));
    return { ok: true, id, quote: null };
  }

  /**
   * Deletes a comment as its author (comments.md §12). A thread delete is the root author's and removes every reply.
   * Deleting a root that has replies promotes the oldest reply in the same write: it takes the root's anchor (re-keyed
   * to its id) and resolution, loses its parentId, and the other replies are re-parented to it.
   */
  remove(id: string, actor: string, scope: CommentDeleteScope): CommentResult {
    if (!ID.test(id)) return refuse(400, 'bad-id');
    const comments = this.doc.getMap<unknown>('comments');
    const record = this.#record(id);
    if (!record) return refuse(404, 'comment-missing');
    if (record.author !== actor) return refuse(403, 'not-author');
    if (record.parentId !== undefined) {
      if (scope === 'thread') return refuse(409, 'not-a-thread');
      this.#writer.write((map) => map.delete(`c:${id}`));
      return { ok: true, id, quote: null };
    }
    const replies: [string, CommentRecord][] = [];
    for (const [key, value] of comments) {
      if (key.startsWith('c:') && (value as CommentRecord | undefined)?.parentId === id) replies.push([key.slice(2), value as CommentRecord]);
    }
    replies.sort(([a, x], [b, y]) => x.createdAt - y.createdAt || seqOf(x) - seqOf(y) || (a < b ? -1 : a > b ? 1 : 0));
    const anchor = comments.get(`a:${id}`) as Anchor | undefined;
    const promoted = scope === 'comment' ? replies[0] : undefined;
    this.#writer.write((map) => {
      map.delete(`c:${id}`);
      map.delete(`a:${id}`);
      if (!promoted) {
        for (const [replyId] of replies) map.delete(`c:${replyId}`);
        return;
      }
      const [newId, reply] = promoted;
      const root: CommentRecord = { ...reply };
      delete root.parentId;
      delete root.resolvedAt;
      delete root.resolvedBy;
      if (record.resolvedAt !== undefined) root.resolvedAt = record.resolvedAt;
      if (record.resolvedBy !== undefined) root.resolvedBy = record.resolvedBy;
      // The thread's place goes with its anchor, whatever a newer server wrote there (the part of a picture it covers).
      for (const field of THREAD_PLACE) {
        delete (root as unknown as Record<string, unknown>)[field];
        const value = (record as unknown as Record<string, unknown>)[field];
        if (value !== undefined) (root as unknown as Record<string, unknown>)[field] = value;
      }
      map.set(`c:${newId}`, root);
      if (anchor) map.set(`a:${newId}`, anchor);
      for (const [replyId, other] of replies.slice(1)) map.set(`c:${replyId}`, { ...other, parentId: newId });
    });
    this.#engine.set(id, undefined);
    if (promoted && anchor) this.#engine.set(promoted[0], anchor);
    return { ok: true, id, quote: null, ...(promoted ? { promoted: promoted[0] } : {}) };
  }

  /** Adds or removes `actor`'s reaction `emoji` (one emoji grapheme) on a comment; at most 20 distinct per comment. */
  react(id: string, actor: string, emoji: string, on: boolean, room = Number.POSITIVE_INFINITY): CommentResult {
    if (!ID.test(id)) return refuse(400, 'bad-id');
    if (!isEmoji(emoji)) return refuse(400, 'bad-emoji');
    const record = this.#record(id);
    if (!record) return refuse(404, 'comment-missing');
    const reactions = coerceReactions(record.reactions);
    const who = reactions[emoji] ?? [];
    if (who.includes(actor) === on) return { ok: true, id, quote: null };
    if (on) {
      if (!reactions[emoji] && Object.keys(reactions).length >= REACTIONS_PER_COMMENT) return refuse(409, 'too-many-reactions');
      reactions[emoji] = [...who, actor];
    } else {
      const rest = who.filter((principal) => principal !== actor);
      if (rest.length) reactions[emoji] = rest;
      else delete reactions[emoji];
    }
    const next: CommentRecord = { ...record, reactions };
    if (on && entryBytes(`c:${id}`, next) - entryBytes(`c:${id}`, record) > room) return refuse(413, 'doc-cap');
    this.#writer.write((map) => map.set(`c:${id}`, next));
    return { ok: true, id, quote: null };
  }

  #record(id: string): CommentRecord | undefined {
    const value = this.doc.getMap<unknown>('comments').get(`c:${id}`);
    return value && typeof value === 'object' ? (value as CommentRecord) : undefined;
  }

  /**
   * Marker import (comments.md §13), right after the import's tree diff in the same turn: each sidecar root whose
   * markers were found gets one anchor from its first marker to its last, a root without markers but with a `quote`
   * gets one search, and replies follow only an anchored root, as moss prunes them.
   *
   * Cost is bounded per import, not per entry: one projection, at most MAX_IMPORT_SEARCHES searches, one ordinal
   * walk and one unit walk. Records are admitted earliest first while their bytes, quotes included, fit `room`.
   */
  importSidecar(sidecar: Record<string, unknown>, marks: ImportedMarks, author: string, maxRecords = COMMENTS_PER_DOC, room = Number.POSITIVE_INFINITY): void {
    const entries = coerceSidecar(sidecar);
    const aligned = marks.ranges.size > 0 && unitText(this.doc) === marks.text;
    if (marks.ranges.size > 0 && !aligned) console.error('comment import: the imported tree does not match the live units; markers dropped');
    const byTime = [...entries].sort((a, b) => a[1].createdAt - b[1].createdAt);
    const spans = new Map<string, { first: number; last: number; block: boolean }>();
    const quoted: [string, Y.ID, Y.ID][] = [];
    let projection: ReturnType<typeof project> | null = null;
    let searches = 0;
    for (const [id, entry] of byTime) {
      if (entry.parentId !== undefined) continue;
      const range = marks.ranges.get(id);
      if (range) {
        if (aligned) spans.set(id, { first: range.first, last: range.last, block: Boolean(range.block) && range.first === range.last });
        continue;
      }
      if (!entry.quote || searches >= MAX_IMPORT_SEARCHES) continue;
      searches += 1;
      projection ??= project(this.doc);
      const found = findQuote(projection.text, { exact: entry.quote, prefix: '', suffix: '' });
      if (!found.range) continue;
      const s = positionAt(projection, found.range.start, 0)?.item;
      const e = positionAt(projection, found.range.end, -1)?.item;
      if (s && e) quoted.push([id, s, e]);
    }
    if (quoted.length) {
      const ordinals = ordinalsOf(this.doc, quoted.flatMap(([, s, e]) => [s, e]));
      for (const [id, s, e] of quoted) {
        const first = ordinals.get(idKey(s));
        const last = ordinals.get(idKey(e));
        if (first !== undefined && last !== undefined && first <= last) spans.set(id, { first, last, block: false });
      }
    }
    const units = spans.size ? unitsAt(this.doc, [...spans.values()].flatMap(({ first, last }) => [first, last])) : new Map<number, Unit>();
    const intervals: [number, number][] = [];
    const roots = new Map<string, Anchor>();
    const records = new Map<string, CommentRecord>();
    let left = room;
    // Each record's seq follows sidecar time, counted before its bytes are.
    const seq = new Map(byTime.map(([id], i) => [id, this.#seq + i + 1]));
    for (const [id, entry] of byTime) {
      const span = spans.get(id);
      if (!span || records.size >= maxRecords) continue;
      const first = units.get(span.first);
      const last = units.get(span.last);
      if (!first || !last || span.last - span.first >= MAX_QUOTE || maxCoverage(intervals, span.first, span.last) >= OVERLAP_CAP) continue;
      const anchor = mintAnchor(first, last, span.block ? 'block' : 'text');
      const record = toRecord(entry, author, seq.get(id)!);
      // A picture comment's part comes with it, on the picture it was drawn on when the sidecar says, else this one.
      const picture = span.block ? pictureOn(this.doc, anchor) : null;
      if (entry.area && picture) record.area = { ...coerceArea(entry.area)!, picture: entry.area.picture ?? pictureKey(picture.src) };
      // The name it was given, kept: it may be the name of a picture since renamed. Else the picture's name now.
      const label = entry.pictureLabel ?? (picture ? pictureLabel(picture) : undefined);
      if (label) record.pictureLabel = label;
      const bytes = entryBytes(`c:${id}`, record) + entryBytes(`a:${id}`, anchor);
      if (bytes > left) continue;
      left -= bytes;
      intervals.push([span.first, span.last]);
      roots.set(id, anchor);
      records.set(id, record);
    }
    for (const [id, entry] of byTime) {
      if (entry.parentId === undefined || !roots.has(entry.parentId) || records.size >= maxRecords) continue;
      const record = { ...toRecord(entry, author, seq.get(id)!), parentId: entry.parentId };
      const bytes = entryBytes(`c:${id}`, record);
      if (bytes > left) continue;
      left -= bytes;
      records.set(id, record);
    }
    if (!records.size) return;
    this.#seq += byTime.length;
    this.#writer.write((map) => {
      for (const [id, record] of records) map.set(`c:${id}`, record);
      for (const [id, anchor] of roots) map.set(`a:${id}`, anchor);
    });
    for (const [id, anchor] of roots) this.#engine.set(id, anchor);
  }

  /** The doc's comments as a push's merge reads them (comment-merge.ts). */
  live(): Map<string, LiveComment> {
    const out = new Map<string, LiveComment>();
    for (const [key, value] of this.doc.getMap<unknown>('comments')) {
      if (!key.startsWith('c:') || !value || typeof value !== 'object') continue;
      const record = value as CommentRecord;
      if (typeof record.text !== 'string') continue;
      out.set(key.slice(2), {
        text: record.text, author: record.author, resolved: typeof record.resolvedAt === 'number',
        ...(typeof record.parentId === 'string' ? { parentId: record.parentId } : {}),
      });
    }
    return out;
  }

  /**
   * Whether a push's planned comments fit before anything of the push lands: the doc's comment count, and their bytes
   * with the largest anchor each new thread can take, within `room`. A refusal, or null.
   */
  fits(plan: readonly PlannedComment[], maxRecords = COMMENTS_PER_DOC, room = Number.POSITIVE_INFINITY): CommentResult | null {
    const added = plan.filter((item) => item.kind === 'root' || item.kind === 'reply').length;
    if (added && this.#count() + added > maxRecords) return refuse(409, 'comment-cap');
    let bytes = 0;
    for (const item of plan) {
      if (item.kind === 'edit') bytes += entryBytes(`c:${item.id}`, { text: item.text }) + ITEM_OVERHEAD * 4;
      else if (item.kind === 'resolve' || item.kind === 'remove') bytes += ITEM_OVERHEAD * 4;
      else bytes += entryBytes(`c:${item.id}`, toRecord(item.entry, 'x'.repeat(64), 0)) + (item.kind === 'root' ? 3 * MAX_QUOTE + 4 * ITEM_OVERHEAD : 0);
    }
    return bytes > room ? refuse(413, 'doc-cap') : null;
  }

  /**
   * A push's planned comments, written in one comments write after its text landed (comment-merge.ts). A new thread is
   * anchored on `spans`' units for its passage; one whose passage is not there is kept orphaned with the file's words for
   * it (`quotes`), so no words are lost, in a note with no text too. Answers how many records it wrote, and each comment
   * it made, with the author of the thread a reply joined, for the bell.
   */
  applyPlan(
    plan: readonly PlannedComment[], spans: ReadonlyMap<string, { first: number; last: number; block: boolean }>, quotes: ReadonlyMap<string, string>, author: string,
  ): { wrote: number; created: PlanCreated[] } {
    const map = this.doc.getMap<unknown>('comments');
    const now = nowSeconds();
    const roots = plan.filter((item): item is Extract<PlannedComment, { kind: 'root' }> => item.kind === 'root');
    const wanted = [...new Set(roots.map((item) => spans.get(item.passage)).filter((span) => span !== undefined).flatMap((span) => [span.first, span.last]))];
    const units = unitsAt(this.doc, wanted);
    // The threads already on the doc count towards each unit's overlap bound, as a create's do.
    const intervals: [number, number][] = [];
    if (wanted.length) {
      const held: [Y.ID, Y.ID][] = [];
      for (const [key, value] of map) {
        if (!key.startsWith('a:') || (value as Anchor | undefined)?.status !== 'anchored') continue;
        const s = safeItem((value as Anchor).start);
        const e = safeItem((value as Anchor).end);
        if (s && e) held.push([s, e]);
      }
      const ordinals = held.length ? ordinalsOf(this.doc, held.flat()) : new Map<string, number>();
      for (const [s, e] of held) {
        const from = ordinals.get(idKey(s));
        const to = ordinals.get(idKey(e));
        if (from !== undefined && to !== undefined && from <= to) intervals.push([from, to]);
      }
    }
    // Keyed, so an edit and a resolve of one comment both land, each on the record the other wrote.
    const writes = new Map<string, unknown>();
    const current = (id: string) => (writes.has(`c:${id}`) ? (writes.get(`c:${id}`) as CommentRecord | undefined) : this.#record(id));
    const anchors: [string, Anchor][] = [];
    const created: PlanCreated[] = [];
    let seq = this.#seq;
    for (const item of plan) {
      if (item.kind === 'root') {
        if (map.has(`c:${item.id}`)) continue;
        const span = spans.get(item.passage);
        const first = span && units.get(span.first);
        const last = span && units.get(span.last);
        let anchor: Anchor | undefined;
        if (span && first && last && span.last - span.first < MAX_QUOTE && maxCoverage(intervals, span.first, span.last) < OVERLAP_CAP) {
          anchor = mintAnchor(first, last, span.block && span.first === span.last ? 'block' : 'text');
          intervals.push([span.first, span.last]);
        } else {
          // Kept detached with the words it was on; an orphan's positions are never read, so it needs no unit.
          const quote = (quotes.get(item.passage) ?? item.entry.quote ?? '').slice(0, MAX_QUOTE);
          anchor = { kind: 'text', start: '', end: '', status: 'orphaned', quote };
        }
        seq += 1;
        writes.set(`c:${item.id}`, toRecord(item.entry, author, seq));
        anchors.push([item.id, anchor]);
        created.push({ id: item.id, text: item.entry.text });
      } else if (item.kind === 'reply') {
        if (map.has(`c:${item.id}`)) continue;
        seq += 1;
        writes.set(`c:${item.id}`, { ...toRecord(item.entry, author, seq), parentId: item.parentId });
        const rootAuthor = current(item.parentId)?.author;
        created.push({ id: item.id, text: item.entry.text, ...(rootAuthor ? { rootAuthor } : {}) });
      } else if (item.kind === 'remove') {
        const record = current(item.id);
        if (!record || record.parentId === undefined || record.author !== author) continue;
        writes.set(`c:${item.id}`, undefined);
      } else if (item.kind === 'edit') {
        const record = current(item.id);
        if (!record || record.author !== author || record.text === item.text) continue;
        writes.set(`c:${item.id}`, { ...record, text: item.text, updatedAt: now });
      } else {
        const record = current(item.id);
        if (!record || record.parentId !== undefined || (record.resolvedAt !== undefined) === item.resolved) continue;
        const next: CommentRecord = { ...record };
        delete next.resolvedAt;
        delete next.resolvedBy;
        if (item.resolved) Object.assign(next, { resolvedAt: now, resolvedBy: item.by });
        writes.set(`c:${item.id}`, next);
      }
    }
    if (!writes.size) return { wrote: 0, created };
    this.#seq = seq;
    this.#writer.write((target) => {
      for (const [key, value] of writes) {
        if (value === undefined) target.delete(key);
        else target.set(key, value);
      }
      for (const [id, anchor] of anchors) target.set(`a:${id}`, anchor);
    });
    for (const [id, anchor] of anchors) this.#engine.set(id, anchor);
    return { wrote: writes.size, created };
  }

  /**
   * A duplicate's snapshot carries the source's records under the source's R. The copy adopts that R, so the copied
   * items stay R's (I1), then deletes every record: comments stay with the source, as moss's duplicate drops them.
   */
  dropCopied(): void {
    const comments = this.doc.getMap<unknown>('comments');
    const clients = new Set<number>();
    for (const item of comments._map.values()) clients.add(item.id.client);
    clients.delete(this.client);
    const [source] = clients;
    const adoptable = clients.size === 1
      && Y.getState(this.doc.store, this.client) === 0
      && (this.doc.store.clients.get(source) ?? []).every((struct) => !(struct instanceof Y.Item) || rootOf(struct) === comments);
    if (adoptable) {
      this.store.setMeta(COMMENTS_CLIENT_META, String(source));
      this.#writer = this.#writerFor(source);
    } else if (clients.size) {
      // Only R ever writes comments, so a copy whose records are not one R's came from outside that rule.
      console.error('duplicate: comment records not written by one reserved writer');
    }
    const keys = [...comments.keys()];
    if (keys.length) this.#writer.write((map) => {
      for (const key of keys) map.delete(key);
    });
    this.#engine = new AnchorEngine(this.doc);
  }

  /**
   * After a version restore (A§14; comments.md limitation 6): each detached comment the version held anchored is
   * minted again on the items the restore wrote for its span, only when both ends are still live, the units between
   * them read exactly as they did in the version, and they stay under OVERLAP_CAP. Ordinals never pick the items: a
   * three-way restore keeps inserts made after its base, which shift them. A server-trusted re-mint, never a search.
   */
  reanchor(spans: RestoredSpans): void {
    const comments = this.doc.getMap<unknown>('comments');
    const wanted = Object.entries(spans).filter(([id]) => comments.has(`c:${id}`)
      && (comments.get(`a:${id}`) as Anchor | undefined)?.status === 'orphaned');
    if (!wanted.length) return;
    const anchoredEnds: Y.ID[] = [];
    for (const [key, value] of this.doc.getMap<Anchor>('comments')) {
      if (!key.startsWith('a:') || value?.status !== 'anchored') continue;
      const s = safeItem(value.start);
      const e = safeItem(value.end);
      if (s && e) anchoredEnds.push(s, e);
    }
    const ordinals = ordinalsOf(this.doc, [...anchoredEnds, ...wanted.flatMap(([, [start, end]]) => [start, end])]);
    const intervals: [number, number][] = [];
    for (let i = 0; i < anchoredEnds.length; i += 2) {
      const a = ordinals.get(idKey(anchoredEnds[i]));
      const b = ordinals.get(idKey(anchoredEnds[i + 1]));
      if (a !== undefined && b !== undefined && a <= b) intervals.push([a, b]);
    }
    const text = unitText(this.doc);
    const fits: [string, number, number, Anchor['kind']][] = [];
    for (const [id, [start, end, kind, quote]] of wanted) {
      const first = ordinals.get(idKey(start));
      const last = ordinals.get(idKey(end));
      if (first === undefined || last === undefined || first > last || last - first >= MAX_QUOTE) continue;
      if (text.slice(first, last + 1) === quote) fits.push([id, first, last, kind]);
    }
    const units = unitsAt(this.doc, fits.flatMap(([, first, last]) => [first, last]));
    const minted = new Map<string, Anchor>();
    for (const [id, first, last, kind] of fits) {
      const s = units.get(first);
      const e = units.get(last);
      if (!s || !e || maxCoverage(intervals, first, last) >= OVERLAP_CAP) continue;
      if (kind === 'block' && (first !== last || !(s.item.content instanceof Y.ContentType))) continue;
      minted.set(id, mintAnchor(s, e, kind === 'block' ? 'block' : 'text'));
      intervals.push([first, last]);
    }
    if (!minted.size) return;
    this.#writer.write((map) => {
      for (const [id, anchor] of minted) map.set(`a:${id}`, anchor);
    });
    for (const [id, anchor] of minted) this.#engine.set(id, anchor);
  }

  #writerFor(r: number): CommentsWriter {
    // The DocDO never writes as R.
    while (this.doc.clientID === r) this.doc.clientID = newCommentsClient(this.doc);
    return new CommentsWriter(this.doc, r);
  }

  #load(): AnchorEngine {
    const engine = new AnchorEngine(this.doc);
    const records: [string, Anchor][] = [];
    for (const [key, value] of this.doc.getMap<Anchor>('comments')) if (key.startsWith('a:')) records.push([key.slice(2), value]);
    engine.load(records);
    return engine;
  }

  #count(): number {
    let n = 0;
    for (const key of this.doc.getMap('comments').keys()) if (key.startsWith('c:')) n += 1;
    return n;
  }

  /** Validates and mints a root's anchor from positions, or from one quote search when it has none (I6). */
  #place(request: CommentCreate['anchor']): { anchor: Anchor } | { error: CommentResult } {
    if (!request || typeof request !== 'object') return { error: refuse(400, 'bad-anchor') };
    let { start, end } = request;
    const quote = typeof request.quote === 'string' ? { exact: request.quote, prefix: '', suffix: '' } : request.quote;
    if (quote && (typeof quote.exact !== 'string' || quote.exact.length > MAX_QUOTE)) return { error: refuse(413, 'quote-too-long') };
    let block = request.kind === 'block';
    if (!start && !end && request.picture !== undefined) {
      // An agent names a picture by its source, the one search a block comment has, at create only (I6).
      // An empty source names the note's only picture.
      if (typeof request.picture !== 'string' || request.picture.length > MAX_QUOTE) return { error: refuse(400, 'bad-anchor') };
      const found = picturesWithSource(this.doc, request.picture);
      if (found.length !== 1) return { error: refuse(409, found.length ? 'picture-ambiguous' : 'picture-not-found') };
      start = end = itemPosition(found[0]!.id);
      block = true;
    }
    if (!start && !end) {
      if (!quote?.exact) return { error: refuse(400, 'bad-anchor') };
      const projection = project(this.doc);
      const found = findQuote(projection.text, { exact: quote.exact, prefix: String(quote.prefix ?? ''), suffix: String(quote.suffix ?? '') });
      if (!found.range) return { error: refuse(409, found.ambiguous ? 'quote-ambiguous' : 'quote-not-found') };
      const s = positionAt(projection, found.range.start, 0);
      const e = positionAt(projection, found.range.end, -1);
      if (!s || !e) return { error: refuse(409, 'quote-not-found') };
      start = encodeRelPos(s);
      end = encodeRelPos(e);
    }
    let s: Y.ID | null;
    let e: Y.ID | null;
    try {
      s = typeof start === 'string' && start ? decodeRelPos(start).item : null;
      e = typeof end === 'string' && end ? decodeRelPos(end).item : null;
    } catch {
      return { error: refuse(400, 'bad-anchor') };
    }
    if (!s || !e) return { error: refuse(400, 'bad-anchor') };
    for (const id of [s, e]) if (id.clock >= Y.getState(this.doc.store, id.client)) return { error: refuse(409, 'anchor-pending') };
    const anchored: [string, string][] = [];
    for (const [key, value] of this.doc.getMap<Anchor>('comments')) {
      if (!key.startsWith('a:') || value?.status !== 'anchored') continue;
      anchored.push([value.start, value.end]);
    }
    const ends = anchored.flatMap(([a, b]) => [a, b]).map((value) => safeItem(value));
    const ordinals = ordinalsOf(this.doc, [s, e, ...ends.filter((id): id is Y.ID => id !== null)]);
    const from = ordinals.get(idKey(s));
    const to = ordinals.get(idKey(e));
    if (from === undefined || to === undefined || from > to) return { error: refuse(409, 'anchor-gone') };
    if (to - from + 1 > MAX_QUOTE) return { error: refuse(413, 'quote-too-long') };
    const intervals: [number, number][] = [];
    for (let i = 0; i < ends.length; i += 2) {
      const a = ends[i] && ordinals.get(idKey(ends[i]!));
      const b = ends[i + 1] && ordinals.get(idKey(ends[i + 1]!));
      if (typeof a === 'number' && typeof b === 'number' && a <= b) intervals.push([a, b]);
    }
    if (maxCoverage(intervals, from, to) >= OVERLAP_CAP) return { error: refuse(409, 'too-many-overlapping') };
    const units = unitsAt(this.doc, [from, to]);
    const first = units.get(from);
    const last = units.get(to);
    if (!first || !last) return { error: refuse(409, 'anchor-gone') };
    if (block && (from !== to || !(first.item.content instanceof Y.ContentType))) return { error: refuse(400, 'bad-anchor') };
    return { anchor: mintAnchor(first, last, block ? 'block' : 'text') };
  }
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** One emoji grapheme: a reaction is never a word, a letter or a space. */
export function isEmoji(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 32) return false;
  return [...graphemes.segment(value)].length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(value);
}

const seqOf = (record: unknown): number => {
  const seq = (record as { seq?: unknown } | null)?.seq;
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
};

function coerceReactions(value: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [emoji, who] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(who)) out[emoji] = who.filter((principal): principal is string => typeof principal === 'string');
  }
  return out;
}

/** Where a comment was before a write that moved blocks: its block as it read, and its first and last unit in it. */
interface Place {
  block: string;
  from?: number;
  to?: number;
}

/** A block as it reads; a table row's or cell's apart from any top-level block's. */
const readOf = (item: Y.Item): string => {
  const kind = String((item.content as Y.ContentType).type instanceof Y.XmlText && ((item.content as Y.ContentType).type as Y.XmlText).getAttribute('__type'));
  return (/^table(row|cell)$/.test(kind) ? `\u0000${kind}\u0000` : '') + (item.content as Y.ContentType).type.toString();
};

/** The blocks holding item, widest first: its table row and that row's cell when it is in one, else its top-level block. */
function blocksOf(root: Y.XmlText, start: Y.Item | null): Y.Item[] {
  let levels: Y.Item[] = [];
  let item = start;
  for (let below: Y.Item | null = null; item && item.parent !== root; below = item, item = (item.parent as Y.AbstractType<unknown>)._item) {
    if (isRow(item)) levels = below ? [item, below] : [item];
  }
  return !item ? [] : levels.length ? levels : [item];
}

/** What `blocksOfComments` keeps for `followMoved`. */
export interface MovedBefore {
  /** Each comment's place in its blocks, widest first, and the photo it is on. */
  places: Map<string, { at: Place[]; picture?: string }>;
  counts: Map<string, number>;
}

const unitKeyOf = (position: string): string => {
  const id = positionItem(position);
  return id ? `${id.client}:${id.clock}` : '';
};

function safeItem(value: string): Y.ID | null {
  try {
    return value ? decodeRelPos(value).item : null;
  } catch {
    return null;
  }
}

/** A b64 RelativePosition naming item `id` itself, as a block comment's start and end do. */
const itemPosition = (id: Y.ID): string =>
  toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ type: null, tname: null, item: { client: id.client, clock: id.clock }, assoc: 0 })));

function rootOf(struct: Y.Item): Y.AbstractType<unknown> | null {
  let type = struct.parent as Y.AbstractType<unknown> | null;
  while (type?._item) type = type._item.parent as Y.AbstractType<unknown>;
  return type;
}

export interface SidecarEntry {
  text: string;
  createdAt: number;
  updatedAt: number;
  source: CommentSource;
  parentId?: string;
  resolvedAt?: number;
  resolvedBy?: CommentSource;
  quote?: string;
  /** A picture comment's part (comments.md §15), with the picture key when the sidecar has one. */
  area?: PictureArea & { picture?: string };
  /** The name of the picture it was on, as the sidecar was given it. */
  pictureLabel?: string;
}

/** Moss's comments.json, kept only where each field has its type (moss's `coerceCommentMetadataMap`). */
export function coerceSidecar(value: unknown): [string, SidecarEntry][] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const out: [string, SidecarEntry][] = [];
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!ID.test(id) || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const { text, createdAt, updatedAt } = entry;
    if (typeof text !== 'string' || text.length > COMMENT_TEXT_MAX) continue;
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) continue;
    out.push([id, {
      text,
      createdAt,
      updatedAt,
      source: isSource(entry.source) ? entry.source : 'user',
      ...(typeof entry.parentId === 'string' && ID.test(entry.parentId) ? { parentId: entry.parentId } : {}),
      ...(typeof entry.resolvedAt === 'number' && Number.isFinite(entry.resolvedAt) ? { resolvedAt: entry.resolvedAt } : {}),
      ...(isSource(entry.resolvedBy) ? { resolvedBy: entry.resolvedBy } : {}),
      ...(typeof entry.quote === 'string' && entry.quote.length <= MAX_QUOTE ? { quote: entry.quote } : {}),
      ...sidecarArea(entry.area),
      ...(typeof entry.pictureLabel === 'string' && entry.pictureLabel.trim() ? { pictureLabel: entry.pictureLabel.slice(0, PICTURE_LABEL_MAX) } : {}),
    }]);
  }
  return out;
}

/** Why a push's comments.json entry is left as it is: not moss's shape, past the comment cap, or holding a picture. */
export type HeldReason = 'invalid' | 'too-long' | 'picture';

/**
 * A push's comments.json read for its merge (comments.md §13): the entries the server takes, and each one it cannot,
 * by why. A held entry is neither changed nor dropped on the server; the answer names it.
 */
export function readFileComments(value: unknown): { file: Map<string, SidecarEntry>; held: Map<string, HeldReason>; raw: Map<string, unknown> } {
  const file = new Map(coerceSidecar(value));
  const held = new Map<string, HeldReason>();
  const raw = new Map<string, unknown>();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { file, held, raw };
  for (const [id, entry] of Object.entries(value as Record<string, unknown>)) {
    const fields = entry && typeof entry === 'object' && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null;
    const pictured = fields && (typeof fields.imageUrl === 'string' || (Array.isArray(fields.imageUrls) && fields.imageUrls.length > 0));
    const reason: HeldReason | null = !file.has(id)
      ? (typeof fields?.text === 'string' && fields.text.length > COMMENT_TEXT_MAX ? 'too-long' : 'invalid')
      : pictured ? 'picture' : null;
    if (!reason) continue;
    file.delete(id);
    held.set(id, reason);
    raw.set(id, entry);
  }
  return { file, held, raw };
}

function sidecarArea(value: unknown): { area?: SidecarEntry['area'] } {
  const area = coerceArea(value);
  if (!area) return {};
  const stored = coerceStoredArea(value);
  return { area: stored ?? area };
}

function toRecord(entry: SidecarEntry, author: string, seq: number): CommentRecord {
  return {
    author,
    text: entry.text,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    source: entry.source,
    ...(entry.resolvedAt !== undefined ? { resolvedAt: entry.resolvedAt } : {}),
    ...(entry.resolvedBy !== undefined ? { resolvedBy: entry.resolvedBy } : {}),
    reactions: {},
    seq,
  };
}

/** A comment a push made: what the bell needs of it. */
export interface PlanCreated {
  id: string;
  text: string;
  rootAuthor?: string;
}

/** Every anchored thread's span, for the moss export that puts its markers back (comments.md §13). */
export function commentSpans(doc: Y.Doc): MarkSpan[] {
  const map = doc.getMap<unknown>('comments');
  const ends: [string, Y.ID, Y.ID, boolean][] = [];
  for (const [key, value] of map) {
    if (!key.startsWith('a:')) continue;
    const id = key.slice(2);
    const anchor = value as Partial<Anchor> | undefined;
    const record = map.get(`c:${id}`) as CommentRecord | undefined;
    if (anchor?.status !== 'anchored' || !record || typeof record !== 'object' || record.parentId !== undefined) continue;
    const s = typeof anchor.start === 'string' ? safeItem(anchor.start) : null;
    const e = typeof anchor.end === 'string' ? safeItem(anchor.end) : null;
    if (s && e) ends.push([id, s, e, anchor.kind === 'block']);
  }
  if (!ends.length) return [];
  const ordinals = ordinalsOf(doc, ends.flatMap(([, s, e]) => [s, e]));
  return ends.flatMap(([id, s, e, block]) => {
    const first = ordinals.get(idKey(s));
    const last = ordinals.get(idKey(e));
    return first !== undefined && last !== undefined && first <= last ? [{ id, first, last, block: block && first === last }] : [];
  });
}

/**
 * The doc's comments as moss's comments.json holds them (comments.md §13): text, times in seconds, who wrote it, the
 * thread and its resolution, which moss also writes on each reply of a resolved thread. A thread whose words are gone
 * is kept with `detached` and the words it was on, fields today's Moss ignores. Ids in order.
 */
export function sidecarOf(doc: Y.Doc): Record<string, Record<string, unknown>> {
  const map = doc.getMap<unknown>('comments');
  const copies = new Map<string, Y.Item[]>();
  const records = new Map<string, CommentRecord>();
  for (const [key, value] of map) {
    if (!key.startsWith('c:') || !value || typeof value !== 'object') continue;
    const record = value as CommentRecord;
    if (typeof record.text === 'string') records.set(key.slice(2), record);
  }
  // Built from entries: an id such as __proto__ is an own key, and the object an ordinary one, which a Durable Object's
  // call can pass back (one with no prototype cannot be cloned).
  const out: [string, Record<string, unknown>][] = [];
  for (const id of [...records.keys()].sort()) {
    const record = records.get(id)!;
    const parent = record.parentId !== undefined ? records.get(record.parentId) : undefined;
    const root = parent && parent.parentId === undefined ? parent : record.parentId === undefined ? record : undefined;
    const entry: Record<string, unknown> = {
      text: record.text,
      createdAt: record.createdAt ?? 0,
      updatedAt: record.updatedAt ?? record.createdAt ?? 0,
      source: isSource(record.source) ? record.source : 'user',
    };
    if (parent && root === parent) entry.parentId = record.parentId;
    if (root && typeof root.resolvedAt === 'number') {
      entry.resolvedAt = root.resolvedAt;
      entry.resolvedBy = isSource(root.resolvedBy) ? root.resolvedBy : 'user';
    }
    if (root === record) {
      const anchor = map.get(`a:${id}`) as Partial<Anchor> | undefined;
      if (anchor?.status !== 'anchored') {
        entry.detached = true;
        if (typeof anchor?.quote === 'string' && anchor.quote) entry.quote = anchor.quote;
      }
      Object.assign(entry, pictureFields(doc, anchor, record, copies));
    }
    out.push([id, entry]);
  }
  return Object.fromEntries(out);
}

/**
 * What a root on a picture says of it in comments.json, for a reader such as an agent (comments.md §15): `picture`, the
 * picture as the note writes it (its source and alt text, and which copy when the note holds it more than once);
 * `area`, the part it covers; `pictureLabel`, its name when the comment was made, which still names it once detached.
 * Moss ignores them, and a push reads none of them as a change.
 */
function pictureFields(doc: Y.Doc, anchor: Partial<Anchor> | undefined, record: CommentRecord, copies: Map<string, Y.Item[]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const on = anchor?.status === 'anchored' && typeof anchor.start === 'string' ? pictureOn(doc, anchor as Anchor) : null;
  if (on) {
    const copy = pictureCopy(doc, anchor as Anchor, copies);
    out.picture = { src: on.src.slice(0, MAX_QUOTE), ...(on.alt ? { alt: on.alt } : {}), ...(copy ?? {}) };
  }
  const area = coerceStoredArea(record.area) ?? coerceArea(record.area);
  if (area) out.area = area;
  if (typeof record.pictureLabel === 'string' && record.pictureLabel.trim()) out.pictureLabel = record.pictureLabel;
  return out;
}

/** One comment as the CLI's `comments` lists it (A§17): a thread's root, then its replies. Times in ms. */
export interface CommentListing {
  id: string;
  parentId: string | null;
  author: string;
  text: string;
  /** The passage a root is anchored on; null for a reply. */
  quote: string | null;
  status: 'anchored' | 'orphaned' | null;
  resolved: boolean;
  createdAt: number;
  /**
   * The picture a root is on (comments.md §15): its source and alt text as they are now, and, when the note holds
   * other copies of it, which one it is (copy `copy` of `copies`, in reading order); absent on anything else.
   */
  picture?: { src: string; alt: string; copy?: number; copies?: number };
  /** The part of the picture it covers, in 0 to 1 from its top-left; absent on a whole-picture comment. */
  area?: PictureArea;
  /** The picture was replaced after the area was drawn on it. */
  pictureChanged?: boolean;
  /** A root on a picture: the picture's name when it was commented on, which still names it once it is detached. */
  pictureLabel?: string;
}

/** Every comment in the doc, threads ordered by when they started, each root followed by its replies. */
export function listComments(doc: Y.Doc): CommentListing[] {
  const map = doc.getMap<unknown>('comments');
  const records: [string, CommentRecord][] = [];
  for (const [key, value] of map) {
    if (!key.startsWith('c:') || !value || typeof value !== 'object') continue;
    const record = value as CommentRecord;
    if (typeof record.author !== 'string' || typeof record.text !== 'string') continue;
    records.push([key.slice(2), record]);
  }
  records.sort(([a, x], [b, y]) => (x.createdAt ?? 0) - (y.createdAt ?? 0) || seqOf(x) - seqOf(y) || (a < b ? -1 : a > b ? 1 : 0));
  const ids = new Set(records.map(([id]) => id));
  const copies = new Map<string, Y.Item[]>();
  const row = ([id, record]: [string, CommentRecord], root: boolean): CommentListing => {
    const anchor = root ? (map.get(`a:${id}`) as Partial<Anchor> | undefined) : undefined;
    const on = anchor?.status === 'anchored' && typeof anchor.start === 'string' ? pictureOn(doc, anchor as Anchor) : null;
    const copy = on ? pictureCopy(doc, anchor as Anchor, copies) : null;
    // A source can be long (an inline picture): the listing names it by its first characters only.
    const named = on ? { ...on, src: on.src.slice(0, MAX_QUOTE) } : null;
    const picture = named && copy ? { ...named, ...copy } : named;
    const area = root ? coerceStoredArea(record.area) : null;
    return {
      id,
      parentId: root ? null : (record.parentId ?? null),
      author: record.author,
      text: record.text,
      quote: typeof anchor?.quote === 'string' ? anchor.quote : null,
      status: anchor?.status === 'anchored' || anchor?.status === 'orphaned' ? anchor.status : null,
      resolved: typeof record.resolvedAt === 'number',
      createdAt: (record.createdAt ?? 0) * 1000,
      ...(picture ? { picture } : {}),
      ...(area ? { area: { x: area.x, y: area.y, w: area.w, h: area.h } } : {}),
      ...(area && picture ? { pictureChanged: pictureKey(picture.src) !== area.picture } : {}),
      ...(root && typeof record.pictureLabel === 'string' ? { pictureLabel: record.pictureLabel } : {}),
    };
  };
  const replies = new Map<string, [string, CommentRecord][]>();
  for (const entry of records) {
    const parent = entry[1].parentId;
    if (parent && ids.has(parent)) replies.set(parent, [...(replies.get(parent) ?? []), entry]);
  }
  const out: CommentListing[] = [];
  for (const entry of records) {
    if (entry[1].parentId && ids.has(entry[1].parentId)) continue;
    out.push(row(entry, true));
    for (const reply of replies.get(entry[0]) ?? []) out.push(row(reply, false));
  }
  return out;
}
