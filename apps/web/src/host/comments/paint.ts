// Comment paint (SP10; docs/design/comments.md §11): derived, never in the doc. In the same task as every editor
// update that moves text, and one animation frame after a comments or filter change, a pass resolves each anchored
// root's positions to Lexical points, then to a DOM Range, and replaces the ranges of the named CSS Custom Highlights (`moss-comment-<color>`, and the `-hover-` and
// `-active-` underlines). A live Range collapses when Lexical rewrites a text node, so ranges are rebuilt, never kept.
// `CSS.highlights` is global, so one registry merges every pane's ranges into each name. Decorators take moss's
// classes on their `[data-block-decorator-key]` wrapper instead. No MarkNode and no `__commentIds` reach the tree.
import { $getAnchorAndFocusForUserState, type Binding, type UserState } from '@lexical/yjs';
import { fromBase64 } from '@moss-multi/core/tree-anchor';
import type { Anchor } from '@moss-multi/core/anchor-frame';
import { pictureOn } from '@moss-multi/core/picture-comment';
import { coerceArea, coerceStoredArea, pictureKey, type PictureArea, type StoredArea } from '@moss-multi/protocol/picture-area';
import { commentThreadFilterAtom } from '@moss/shared/state/note-atoms';
import { getDefaultStore } from 'jotai';
import { $getNodeByKey, $isDecoratorNode, $isElementNode, $isTextNode, type LexicalEditor } from 'lexical';
import * as Y from 'yjs';
import { scopeHighlights } from '../highlight-scope.ts';
import { areaRect, notifyAreas, onShapeGone, PENDING_PICTURE, pendingShape, settleShape } from './areas.ts';
import { pictureAreasOn, subscribePictureAreas } from './areas-switch.ts';
import { colorOf } from './atoms.ts';
import { BODY_BINDING_ATTR } from '@moss-multi/protocol/dom-contract';
import { offerKept } from './held.ts';
import { kept, landedIn } from './kept.ts';
import { liveItem, modelFor, type CommentsModel } from './model.ts';
import { myPrincipalId } from './people.ts';
import { watchPictureCuts } from './picture-cut.ts';

const COLORS = [0, 3, 4] as const;

export interface Painted {
  color: number;
  ranges: Range[];
  /** The Lexical key of the node the comment starts in (a decorator's own key for a block comment). */
  key: string;
  /** A block comment's decorator wrapper. */
  block: HTMLElement | null;
  /** A comment on part of a picture (comments.md §15): the part, in 0 to 1 of the picture. */
  area?: PictureArea;
  /** The picture was replaced after the area was drawn on it. */
  changed?: boolean;
  author?: string;
  resolved?: boolean;
}

const supported = (): boolean => typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined';

class Painter {
  hover: string | null = null;
  active: string | null = null;
  #frame: number | null = null;
  #painted = new Map<string, Painted>();
  #boxes: [string, DOMRect[]][] | null = null;
  readonly model: CommentsModel;

  constructor(readonly editor: LexicalEditor, readonly binding: Binding) {
    this.model = modelFor(binding.doc);
  }

  get docId(): string {
    return this.binding.id;
  }

  get painted(): Map<string, Painted> {
    return this.#painted;
  }

  set painted(next: Map<string, Painted>) {
    this.#painted = next;
    this.#boxes = null;
    this.#areas = null;
  }

  #areas: Map<string, string[]> | null = null;

  /** The roots painted on parts of each picture, by its node key: built once per paint, read by every picture's layer. */
  areaIds(nodeKey: string): string[] {
    if (!this.#areas) {
      this.#areas = new Map();
      for (const [id, entry] of this.#painted) {
        if (!entry.area) continue;
        const ids = this.#areas.get(entry.key);
        if (ids) ids.push(id);
        else this.#areas.set(entry.key, [id]);
      }
    }
    return this.#areas.get(nodeKey) ?? [];
  }

  /** Layout moved (a scroll, a resize): the cached boxes are stale. */
  invalidate = (): void => {
    this.#boxes = null;
  };

  #measure: number | null = null;

  /** A picture loaded or resized: its boxes are stale, and the gutter measures again in the next frame. */
  resized(): void {
    this.#boxes = null;
    if (this.#measure !== null || typeof requestAnimationFrame === 'undefined') return;
    this.#measure = requestAnimationFrame(() => {
      this.#measure = null;
      if (painters.get(this.editor) === this) notifyPaint(this.editor);
    });
  }

  /** Each painted root's boxes in viewport coordinates, measured once per paint, scroll or resize. */
  boxes(): [string, DOMRect[]][] {
    this.#boxes ??= [...this.#painted].map(([id, entry]) => [id, entry.block
      ? [(entry.area && areaRect(entry.block, entry.area)) || entry.block.getBoundingClientRect()]
      : entry.ranges.flatMap((range) => [...range.getClientRects()])]);
    return this.#boxes;
  }

  schedule = (): void => {
    if (this.#frame !== null || typeof requestAnimationFrame === 'undefined') return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = null;
      this.paint();
    });
  };

  cancel(): void {
    if (this.#frame !== null) cancelAnimationFrame(this.#frame);
    this.#frame = null;
    if (this.#measure !== null) cancelAnimationFrame(this.#measure);
    this.#measure = null;
  }

  paint(): void {
    const next = new Map<string, Painted>();
    const records = this.model.records();
    const filter = getDefaultStore().get(commentThreadFilterAtom(this.docId));
    const areas = pictureAreasOn();
    const root = this.editor.getRootElement();
    if (root) {
      this.editor.getEditorState().read(() => {
        for (const id of this.model.anchoredRoots()) {
          const record = records.get(id);
          const anchor = this.model.anchor(id);
          if (!record || record.parentId !== undefined || anchor?.status !== 'anchored') continue;
          const resolved = record.resolvedAt !== undefined;
          if ((filter === 'open' && resolved) || (filter === 'resolved' && !resolved)) continue;
          const painted = this.#resolve(anchor, root);
          if (!painted) continue;
          const entry: Painted = { ...painted, color: colorOf(record), author: record.author, resolved };
          // A comment on part of a picture paints its part, not the whole block (comments.md §15); with its switch off,
          // the whole picture, as any comment on it.
          const stored = anchor.kind === 'block' && areas ? storedArea(record.area) : null;
          const picture = stored ? pictureOn(this.binding.doc, anchor) : null;
          if (stored && picture) {
            const held = pendingShape(this.docId, id);
            if (held && held.x === stored.x && held.y === stored.y && held.w === stored.w && held.h === stored.h) settleShape(this.docId, id);
            entry.area = (held && pendingShape(this.docId, id)) ?? { x: stored.x, y: stored.y, w: stored.w, h: stored.h };
            entry.changed = stored.picture !== '' && pictureKey(picture.src) !== stored.picture;
          }
          next.set(id, entry);
        }
      });
    }
    this.painted = next;
    refreshHighlights();
    notifyPaint(this.editor);
  }

  /** The DOM range (or decorator wrapper) of an anchored record, or null while it does not resolve in this editor. */
  #resolve(anchor: Anchor, root: HTMLElement): Omit<Painted, 'color'> | null {
    const doc = this.binding.doc;
    const start = liveItem(doc, anchor.start);
    const end = liveItem(doc, anchor.end);
    if (!start || !end) return null;
    if (anchor.kind === 'block') {
      const type = start.content instanceof Y.ContentType ? (start.content.type as Y.AbstractType<unknown> & { _collabNode?: { _key: string } }) : null;
      const key = type?._collabNode?._key;
      if (!key) return null;
      const block = root.querySelector<HTMLElement>(`[data-block-decorator-key="${CSS.escape(key)}"]`) ?? this.editor.getElementByKey(key);
      return block ? { ranges: [], key, block } : null;
    }
    const state = { anchorPos: decode(anchor.start), focusPos: decode(anchor.end) } as unknown as UserState;
    const points = $getAnchorAndFocusForUserState(this.binding, state);
    if (points.anchorKey === null || points.focusKey === null) return null;
    const from = domPoint(this.editor, points.anchorKey, points.anchorOffset, false);
    const to = domPoint(this.editor, points.focusKey, points.focusOffset, true);
    if (!from || !to) return null;
    const range = document.createRange();
    try {
      range.setStart(from[0], from[1]);
      range.setEnd(to[0], to[1]);
    } catch {
      return null;
    }
    return range.collapsed ? null : { ranges: [range], key: points.anchorKey, block: null };
  }
}

const decode = (value: string) => Y.decodeRelativePosition(fromBase64(value));

/** A record's area, with `picture` '' for a pending comment's, which has no picture key until the server writes it. */
function storedArea(value: unknown): StoredArea | null {
  const stored = coerceStoredArea(value);
  if (stored) return stored;
  const area = (value as { picture?: unknown } | null)?.picture === PENDING_PICTURE ? coerceArea(value) : null;
  return area ? { ...area, picture: '' } : null;
}

/**
 * A point from @lexical/yjs as a DOM position: a text node's character offset, an element's child offset, or the
 * edge of an inline decorator (whose offset the binding reports in Yjs units, so its node index is used instead).
 */
function domPoint(editor: LexicalEditor, key: string, offset: number, end: boolean): [Node, number] | null {
  const node = $getNodeByKey(key);
  if (!node) return null;
  if ($isTextNode(node)) {
    let text: Node | null = editor.getElementByKey(key);
    while (text && text.nodeType !== Node.TEXT_NODE) text = text.firstChild;
    return text ? [text, Math.min(offset, text.textContent?.length ?? 0)] : null;
  }
  if ($isDecoratorNode(node)) {
    const element = editor.getElementByKey(key);
    const parent = element?.parentNode;
    if (!element || !parent) return null;
    const index = Array.prototype.indexOf.call(parent.childNodes, element) as number;
    return [parent, end ? index + 1 : index];
  }
  if ($isElementNode(node)) {
    const element = editor.getElementByKey(key);
    return element ? [element, Math.min(offset, element.childNodes.length)] : null;
  }
  return null;
}

const painters = new Map<LexicalEditor, Painter>();

const ACTIVE_BLOCK = 'comment-highlight-active';
const HOVER_BLOCK = 'comment-decorator-hover';
/** Decorator wrappers the last refresh gave moss's classes to (a block may hold several comments). */
let decorated = new Set<HTMLElement>();

/**
 * Sets moss's active and hover classes once per decorator wrapper, from all of its painted comments in every pane,
 * and clears them from wrappers no comment paints any more (filtered out, deleted, or their painter unbound).
 */
function refreshBlocks(): void {
  const blocks = new Map<HTMLElement, { active: boolean; hover: boolean }>();
  for (const painter of painters.values()) {
    for (const [id, entry] of painter.painted) {
      // An area's lines are on its own edges (PictureAreas), never on the picture's.
      if (!entry.block || entry.area) continue;
      const state = blocks.get(entry.block) ?? { active: false, hover: false };
      state.active ||= painter.active === id;
      state.hover ||= painter.hover === id;
      blocks.set(entry.block, state);
    }
  }
  for (const element of decorated) if (!blocks.has(element)) element.classList.remove(ACTIVE_BLOCK, HOVER_BLOCK);
  for (const [element, state] of blocks) {
    element.classList.toggle(ACTIVE_BLOCK, state.active);
    element.classList.toggle(HOVER_BLOCK, state.hover);
  }
  decorated = new Set(blocks.keys());
  // The pictures' layers hear only a change in what they show, never an edit that leaves every area as it was.
  const seen = areasShown();
  if (seen !== shownAreas) {
    shownAreas = seen;
    notifyAreas();
  }
}

/** Each pane's painted areas as the pictures' layers and cards show them, compared from one refresh to the next. */
let shownAreas = '';
const serials = new WeakMap<Painter, number>();
let serial = 0;

function areasShown(): string {
  const out: unknown[] = [];
  for (const painter of painters.values()) {
    let mark = serials.get(painter);
    if (mark === undefined) serials.set(painter, (mark = ++serial));
    out.push(mark);
    for (const [id, entry] of painter.painted) {
      if (!entry.area) continue;
      const { x, y, w, h } = entry.area;
      out.push([id, entry.key, x, y, w, h, entry.color, entry.author, entry.changed, painter.hover === id, painter.active === id]);
    }
  }
  return JSON.stringify(out);
}

/** Rebuilds every named highlight from every pane's painted ranges, and the decorators' classes. */
function refreshHighlights(): void {
  refreshBlocks();
  if (!supported()) return;
  scopeHighlights();
  const sets = new Map<string, Range[]>();
  const add = (name: string, ranges: Range[]) => {
    const into = sets.get(name);
    if (into) for (const range of ranges) into.push(range);
  };
  for (const color of COLORS) for (const kind of ['', 'hover-', 'active-']) sets.set(`moss-comment-${kind}${color}`, []);
  for (const painter of painters.values()) {
    for (const [id, entry] of painter.painted) {
      add(`moss-comment-${entry.color}`, entry.ranges);
      if (painter.hover === id) add(`moss-comment-hover-${entry.color}`, entry.ranges);
      if (painter.active === id) add(`moss-comment-active-${entry.color}`, entry.ranges);
    }
  }
  for (const [name, ranges] of sets) {
    if (ranges.length) CSS.highlights.set(name, new Highlight(...ranges));
    else CSS.highlights.delete(name);
  }
}

/**
 * Paints `editor`'s comments while its binding lives (the collaboration plugin's seam calls this with the binding it
 * made). Returns the stop.
 */
export function bindCommentPaint(editor: LexicalEditor, binding: Binding): () => void {
  painters.get(editor)?.cancel();
  const painter = new Painter(editor, binding);
  painters.set(editor, painter);
  const stops = [
    // An update that moved text repaints at once, after the binding's own listener synced it to Yjs and before the
    // browser renders: Lexical rewrites a text node's data, which collapses the ranges painted on it, so a deferred
    // pass would leave a frame without the highlight. A selection-only update moves no text.
    editor.registerUpdateListener(({ dirtyElements, dirtyLeaves }) => {
      if (dirtyElements.size === 0 && dirtyLeaves.size === 0) return;
      painter.cancel();
      painter.paint();
    }),
    painter.model.subscribe(painter.schedule),
    getDefaultStore().sub(commentThreadFilterAtom(binding.id), painter.schedule),
    watchLayout(editor, painter.invalidate),
    offerWhenBound(editor, binding),
    watchPictureCuts(editor, painter.model),
  ];
  painter.schedule();
  return () => {
    for (const stop of stops) stop();
    painter.cancel();
    if (painters.get(editor) === painter) {
      painters.delete(editor);
      refreshHighlights();
      notifyPaint(editor);
    }
  };
}

/** The note each editor last offered kept words for: a binding again (a reconnect, a role change) is the same opening. */
const offeredIn = new WeakMap<LexicalEditor, string>();

/**
 * Once the note's body is bound, and so its comments are here, offers back what the device kept of its comment boxes
 * (kept.ts): once each time a pane opens the note, not again when its binding is made again, while its boxes stand.
 */
function offerWhenBound(editor: LexicalEditor, binding: Binding): () => void {
  if (offeredIn.get(editor) === binding.id) return () => undefined;
  // Only what this page's boxes kept before the note opened: what she types after is hers to send.
  const mark = kept.mark();
  let done = false;
  let observer: MutationObserver | null = null;
  const look = () => {
    const state = editor.getRootElement()?.getAttribute(BODY_BINDING_ATTR);
    if (done || (state !== 'live' && state !== 'readonly')) return;
    done = true;
    offeredIn.set(editor, binding.id);
    observer?.disconnect();
    const model = modelFor(binding.doc);
    void kept.take(binding.id, mark, (words) => landedIn((id) => model.record(id), myPrincipalId(), words))
      .then((offers) => offerKept(binding.id, offers), () => undefined);
  };
  const unroot = typeof MutationObserver === 'undefined' ? () => undefined : editor.registerRootListener((root) => {
    observer?.disconnect();
    if (!root) return;
    observer = new MutationObserver(look);
    observer.observe(root, { attributes: true, attributeFilter: [BODY_BINDING_ATTR] });
    look();
  });
  return () => {
    done = true;
    observer?.disconnect();
    unroot();
  };
}

/** Calls `moved` when layout may have moved the editor's text in the viewport: any scroll, a resize, a root resize. */
function watchLayout(editor: LexicalEditor, moved: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('scroll', moved, { capture: true, passive: true });
  window.addEventListener('resize', moved);
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(moved);
  const unroot = observer
    ? editor.registerRootListener((root) => {
      observer.disconnect();
      if (root) observer.observe(root);
    })
    : () => {};
  return () => {
    window.removeEventListener('scroll', moved, { capture: true });
    window.removeEventListener('resize', moved);
    unroot();
    observer?.disconnect();
  };
}

export const painterOf = (editor: LexicalEditor): Painter | undefined => painters.get(editor);

const paintListeners = new Map<LexicalEditor, Set<() => void>>();
const anyPaintListeners = new Set<() => void>();

function notifyPaint(editor: LexicalEditor): void {
  for (const listener of paintListeners.get(editor) ?? []) listener();
  for (const listener of anyPaintListeners) listener();
}

/** Calls `listener` after each paint of any editor, including a binding's start and end. */
export function subscribeAnyPaint(listener: () => void): () => void {
  anyPaintListeners.add(listener);
  return () => {
    anyPaintListeners.delete(listener);
  };
}

/**
 * Editors a pane binds to a shared doc, for the pane's whole life: the painter comes and goes with the collaboration
 * plugin (a resync, another pane holding the doc), and the editor stays shared meanwhile.
 */
const shared = new Map<LexicalEditor, string>();

/** The pane binds `editor` to `docId` until the returned release. */
export function markShared(editor: LexicalEditor, docId: string): () => void {
  shared.set(editor, docId);
  notifyPaint(editor);
  return () => {
    if (shared.get(editor) !== docId) return;
    shared.delete(editor);
    notifyPaint(editor);
  };
}

/** Whether a pane binds `editor` to a shared doc; false for the file-backed editor bundle. */
export const isShared = (editor: LexicalEditor): boolean => shared.has(editor);

/** The shared doc a pane binds `editor` to, or null. */
export const sharedDocOf = (editor: LexicalEditor): string | null => shared.get(editor) ?? null;

/** Whether some editor in this tab is bound to the shared doc `docId`. */
export function noteBound(docId: string): boolean {
  for (const id of shared.values()) if (id === docId) return true;
  return false;
}

/** Calls `listener` after each paint of `editor`, including one whose binding comes later (the gutter re-measures). */
export function subscribePaint(editor: LexicalEditor, listener: () => void): () => void {
  const set = paintListeners.get(editor) ?? new Set<() => void>();
  set.add(listener);
  paintListeners.set(editor, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) paintListeners.delete(editor);
  };
}

/** moss's active-thread underline (the open popover's comment), or none. */
export function setActive(editor: LexicalEditor, id: string | null): void {
  const painter = painters.get(editor);
  if (!painter || painter.active === id) return;
  painter.active = id;
  refreshHighlights();
}

/** moss's hover underline (a hovered gutter icon or highlight), or none. */
export function setHover(editor: LexicalEditor, id: string | null): void {
  const painter = painters.get(editor);
  if (!painter || painter.hover === id) return;
  painter.hover = id;
  refreshHighlights();
}

const contains = (rect: DOMRect, x: number, y: number) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;

/**
 * The comments painted under the viewport point (x, y) in `editor`, by hit-testing their ranges' boxes (cached until
 * the next paint, scroll or resize).
 */
export function commentsAtPoint(editor: LexicalEditor, x: number, y: number): string[] {
  const painter = painters.get(editor);
  if (!painter) return [];
  const hits = painter.boxes().filter(([, rects]) => rects.some((rect) => contains(rect, x, y)));
  // Over a picture, the smallest part under the pointer is the one comment there, as a click opens (comments.md §15).
  const part = smallest(hits.filter(([id]) => painter.painted.get(id)?.area).map(([id, rects]) => ({ id, rect: rects[0]! })));
  return part ? [part] : hits.map(([id]) => id);
}

/** The id of the smallest of these parts' boxes, or null when there are none. */
export function smallest(parts: { id: string; rect: DOMRect }[]): string | null {
  let best: { id: string; size: number } | null = null;
  for (const { id, rect } of parts) {
    const size = rect.width * rect.height;
    if (!best || size < best.size) best = { id, size };
  }
  return best?.id ?? null;
}

/** A picture in editor loaded or resized (PictureAreas): its comments' hit boxes and gutter icons follow it. */
export function pictureResized(editor: LexicalEditor): void {
  painters.get(editor)?.resized();
}

/**
 * Hit-tests the latest pointer position over `root` at most once per animation frame and hands `onHit` the comments
 * under it, while the editor's paint is bound. Returns the stop, which also drops a frame already queued.
 */
export function trackCommentHover(editor: LexicalEditor, root: HTMLElement, onHit: (ids: string[]) => void): () => void {
  let frame: number | null = null;
  let x = 0;
  let y = 0;
  const move = (event: MouseEvent) => {
    x = event.clientX;
    y = event.clientY;
    frame ??= requestAnimationFrame(() => {
      frame = null;
      // An unbound editor (its painter disposed) has no hover to report.
      if (painters.has(editor)) onHit(commentsAtPoint(editor, x, y));
    });
  };
  // A pointer that left the body ends its hover (the caller's mouseout); a frame queued before must not bring it back.
  const leave = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  };
  root.addEventListener('mousemove', move);
  root.addEventListener('mouseleave', leave);
  return () => {
    root.removeEventListener('mousemove', move);
    root.removeEventListener('mouseleave', leave);
    leave();
  };
}

/** One comment on part of a picture as PictureAreas draws it. */
export interface AreaView {
  id: string;
  area: PictureArea;
  color: number;
  hover: boolean;
  active: boolean;
  author: string;
  changed: boolean;
}

/** The painted comments on parts of the picture `nodeKey` in `editor`, in paint order (comments.md §15). */
export function areasOn(editor: LexicalEditor, nodeKey: string): AreaView[] {
  const painter = painters.get(editor);
  if (!painter) return [];
  const out: AreaView[] = [];
  for (const id of painter.areaIds(nodeKey)) {
    const entry = painter.painted.get(id);
    if (!entry?.area) continue;
    out.push({
      id, area: entry.area, color: entry.color, hover: painter.hover === id, active: painter.active === id,
      author: entry.author ?? '', changed: entry.changed === true,
    });
  }
  return out;
}

/** Repaints every pane now, as after a comments change (an area being reshaped moves its paint at once). */
export function repaintAll(): void {
  for (const painter of painters.values()) painter.schedule();
}

// Turning the picture-areas switch on or off repaints every pane: its parts show, or their pictures' whole comments.
subscribePictureAreas(repaintAll);
// A reshape's held shape that expires unread paints the stored one again.
onShapeGone(repaintAll);

/** Whether root `id` of `docId`, as some pane paints it, covers part of a picture replaced since (comments.md §15). */
export function pictureChangedFor(docId: string, id: string): boolean {
  for (const painter of painters.values()) if (painter.docId === docId && painter.painted.get(id)?.changed) return true;
  return false;
}
