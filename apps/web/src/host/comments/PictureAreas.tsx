// The layer over a picture that holds its comments on parts of it (docs/design/comments.md §15). It draws only what
// moss already draws for a comment: the comment highlight token behind the picture's colors (a multiply blend, so it
// only darkens) and, on hover or open, moss's two short block lines on the area's top and bottom edges. While Add
// comment waits for a pick, it takes a click (the whole picture, as today) or a drag (an area), by mouse, pen or
// touch, or the keyboard. The open comment's author can drag its edges to change it. Nothing here writes the doc.
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import type { LexicalEditor } from 'lexical';
import { useStore } from 'jotai';
import { coerceArea, sameArea, type PictureArea } from '@moss-multi/protocol/picture-area';
import {
  useCallback, useEffect, useRef, useState, useSyncExternalStore,
  type JSX, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject,
} from 'react';
import { reshapeArea } from './api.ts';
import { areasVersion, cancelPick, draftOn, finishPick, partWithWords, pickBegins, pickingOn, shownPicture, subscribeAreas } from './areas.ts';
import { pictureAreasOn, subscribePictureAreas } from './areas-switch.ts';
import { areasOn, painterOf, pictureResized, repaintAll, type AreaView } from './paint.ts';
import { myPrincipalId } from './people.ts';
import { swallowNextClick } from '../media/release-click.ts';

/** moss's block gap line (block-node-primitives.tsx BLOCK_GAP_CURSOR_LINE_CLASSNAME), without its gap hover. */
const LINE = 'editor-block-gap-cursor-line moss-picture-area-line rounded-full opacity-0 transition-opacity';
/** A pointer that moves less than this is a click: the whole picture. */
const DRAG_SLOP = { mouse: 4, pen: 6, touch: 10 } as Record<string, number>;
/** Arrow keys move or size an area by a twentieth of the picture, Alt for a hundredth. */
/** How far a finger may move and still tap an edge to choose it. */
const TAP_SLOP = 10;
const STEP = 0.05;
const FINE_STEP = 0.01;
/** The area the keyboard starts from: the picture's middle third. */
const KEYBOARD_START: PictureArea = { x: 1 / 3, y: 1 / 3, w: 1 / 3, h: 1 / 3 };

type Edge = 'top' | 'bottom' | 'left' | 'right';

const pct = (area: PictureArea) => ({
  left: (area.x * 100) + '%', top: (area.y * 100) + '%', width: (area.w * 100) + '%', height: (area.h * 100) + '%',
});

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

/** The box between two points in 0 to 1 of the layer. */
function between(a: [number, number], b: [number, number]): PictureArea {
  const x = clamp(Math.min(a[0], b[0]), 0, 1);
  const y = clamp(Math.min(a[1], b[1]), 0, 1);
  return { x, y, w: clamp(Math.max(a[0], b[0]), 0, 1) - x, h: clamp(Math.max(a[1], b[1]), 0, 1) - y };
}

/** `area` with one edge moved to `to` (0 to 1), never past the opposite edge. */
function withEdge(area: PictureArea, edge: Edge, to: number): PictureArea {
  const min = 0.005;
  const right = area.x + area.w;
  const bottom = area.y + area.h;
  if (edge === 'left') { const x = clamp(to, 0, right - min); return { ...area, x, w: right - x }; }
  if (edge === 'right') return { ...area, w: clamp(to, area.x + min, 1) - area.x };
  if (edge === 'top') { const y = clamp(to, 0, bottom - min); return { ...area, y, h: bottom - y }; }
  return { ...area, h: clamp(to, area.y + min, 1) - area.y };
}

/** Where an edge of area is, from 0 to 1. */
const edgeAt = (area: PictureArea, edge: Edge): number =>
  edge === 'left' ? area.x : edge === 'right' ? area.x + area.w : edge === 'top' ? area.y : area.y + area.h;

/** An arrow key's move of the keyboard area: Shift sizes it from its far edges, otherwise it moves whole. */
function stepped(area: PictureArea, key: string, shift: boolean, step: number): PictureArea {
  const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0;
  const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0;
  if (shift) return { ...area, w: clamp(area.w + dx, step, 1 - area.x), h: clamp(area.h + dy, step, 1 - area.y) };
  return { ...area, x: clamp(area.x + dx, 0, 1 - area.w), y: clamp(area.y + dy, 0, 1 - area.h) };
}

/** The picture's height, kept as it loads or resizes; each change moves its comments' hit boxes and gutter icons. */
function useLayerSize(editor: LexicalEditor, image: RefObject<HTMLImageElement | null>): number | null {
  const [height, setHeight] = useState<number | null>(null);
  useEffect(() => {
    const element = image.current;
    if (!element) return;
    const measure = () => {
      setHeight(element.offsetHeight || null);
      pictureResized(editor);
    };
    measure();
    element.addEventListener('load', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => {
      element.removeEventListener('load', measure);
      observer?.disconnect();
    };
  }, [editor, image]);
  return height;
}

interface Snapshot {
  areas: AreaView[];
  picking: boolean;
  draft: PictureArea | null;
}

/**
 * The comment layer of the picture `nodeKey`, laid over `image` (ImageNode's seam). An editor with no shared doc
 * has nothing to draw, and the layer stays empty.
 */
export function PictureAreas({ nodeKey, image }: { nodeKey: string; image: RefObject<HTMLImageElement | null> }): JSX.Element | null {
  // Off, the picture has no layer: nothing subscribes, measures or observes (areas-switch.ts).
  const on = useSyncExternalStore(subscribePictureAreas, pictureAreasOn, () => false);
  return on ? <Layer nodeKey={nodeKey} image={image} /> : null;
}

const EMPTY: Snapshot = { areas: [], picking: false, draft: null };

function Layer({ nodeKey, image }: { nodeKey: string; image: RefObject<HTMLImageElement | null> }): JSX.Element {
  const [editor] = useLexicalComposerContext();
  // The picture's snapshot is read again only after an area change (areasVersion), and stays the same object while
  // what it shows is the same, so the layer renders only when its own areas, pick or draft change.
  const cache = useRef<{ version: number; editor: LexicalEditor; nodeKey: string; json: string; snapshot: Snapshot } | null>(null);
  const read = useCallback((): Snapshot => {
    const version = areasVersion();
    const held = cache.current;
    if (held && held.version === version && held.editor === editor && held.nodeKey === nodeKey) return held.snapshot;
    const snapshot: Snapshot = { areas: areasOn(editor, nodeKey), picking: pickingOn(editor) === nodeKey, draft: draftOn(editor, nodeKey) };
    const json = JSON.stringify(snapshot);
    const same = held && held.editor === editor && held.nodeKey === nodeKey && held.json === json;
    cache.current = { version, editor, nodeKey, json, snapshot: same ? held.snapshot : snapshot };
    return cache.current.snapshot;
  }, [editor, nodeKey]);
  const state = useSyncExternalStore(subscribeAreas, read, () => EMPTY);
  const height = useLayerSize(editor, image);
  const layer = useRef<HTMLDivElement>(null);
  const me = myPrincipalId();

  return (
    <div
      ref={layer}
      data-picture-areas=""
      className="moss-picture-areas"
      style={height ? { height: height + 'px' } : { bottom: 0 }}
    >
      {state.areas.map((view) => (
        <AreaBox key={view.id} view={view} nodeKey={nodeKey} layer={layer} editable={view.active && !!me && view.author === me} />
      ))}
      {state.draft && !state.picking ? <DraftBox area={state.draft} /> : null}
      {state.picking ? <PickLayer nodeKey={nodeKey} layer={layer} /> : null}
    </div>
  );
}

function Lines(): JSX.Element {
  return (
    <>
      <span aria-hidden className={LINE} data-edge="top" />
      <span aria-hidden className={LINE} data-edge="bottom" />
    </>
  );
}

/**
 * The area being picked or written about: moss's open-comment lines, the class moss keeps showing while its comment
 * box is open (MarkdownEditor.css hides the hover lines then), with no highlight, as a selection being commented on.
 */
function DraftBox({ area }: { area: PictureArea }): JSX.Element {
  return (
    <div className="moss-picture-area moss-picture-area-draft comment-highlight-active" data-comment-area-draft="" style={pct(area)}>
      <Lines />
    </div>
  );
}

/** One comment's area: the highlight at rest, the lines on hover and open, and its edges for its author while open. */
function AreaBox({ view, nodeKey, layer, editable }: { view: AreaView; nodeKey: string; layer: RefObject<HTMLDivElement | null>; editable: boolean }): JSX.Element {
  const [editor] = useLexicalComposerContext();
  const [shape, setShape] = useState<PictureArea | null>(null);
  const area = shape ?? view.area;
  const latest = useRef(area);
  latest.current = area;
  const commitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The note and picture a change in progress was started on: what it saves to, even once the box has gone. */
  const started = useRef<{ docId: string; picture: string | null } | null>(null);
  /** Under a finger, the edge a tap chose: only it takes a drag, so a scroll that starts on an edge scrolls. */
  const [armed, setArmed] = useState<Edge | null>(null);
  useEffect(() => {
    if (!editable) setArmed(null);
  }, [editable]);

  const begin = useCallback(() => {
    const docId = painterOf(editor)?.docId;
    started.current ??= docId ? { docId, picture: shownPicture(editor, nodeKey) } : null;
  }, [editor, nodeKey]);

  const commit = useCallback((next: PictureArea) => {
    const at = started.current;
    started.current = null;
    if (commitTimer.current) clearTimeout(commitTimer.current);
    commitTimer.current = null;
    const area = coerceArea(next);
    setShape(null);
    // Only a finished change is saved: a press with no move, or a drag back to where it was, leaves the comment as it
    // is, "Picture changed" included. It is drawn on the picture shown when it started (comments.md §15).
    if (!at || !area || sameArea(area, view.area)) return;
    void reshapeArea(at.docId, view.id, area, at.picture ?? undefined).then(() => repaintAll());
    repaintAll();
  }, [view.id, view.area]);
  const commitRef = useRef(commit);
  commitRef.current = commit;

  // A nudge still waiting to save when the box goes (the note left, the switch turned off) or the page does (a
  // reload, a closed tab, a frame removed) is saved now.
  useEffect(() => {
    const flush = () => {
      if (commitTimer.current) commitRef.current(latest.current);
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, []);

  const drag = (edge: Edge) => (event: ReactPointerEvent<HTMLElement>) => {
    const box = layer.current?.getBoundingClientRect();
    if (!box || box.width === 0 || box.height === 0) return;
    if (event.pointerType !== 'mouse' && armed !== edge) {
      // A finger first taps the edge it means to move; until then the touch is the page's, and a swipe scrolls.
      const from = { x: event.clientX, y: event.clientY };
      const target = event.currentTarget;
      const up = (ended: PointerEvent) => {
        target.removeEventListener('pointerup', up);
        target.removeEventListener('pointercancel', up);
        if (ended.type === 'pointerup' && Math.hypot(ended.clientX - from.x, ended.clientY - from.y) < TAP_SLOP) setArmed(edge);
      };
      target.addEventListener('pointerup', up);
      target.addEventListener('pointercancel', up);
      return;
    }
    // A nudge still waiting to save is saved now: the drag starts from it, and its timer cannot fire mid-drag.
    if (commitTimer.current) commit(latest.current);
    begin();
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    // The edge moves by as much as the pointer does, wherever on the edge it was grabbed.
    const horizontal = edge === 'left' || edge === 'right';
    const from = latest.current;
    const fromEdge = edgeAt(from, edge);
    const grab = horizontal ? event.clientX : event.clientY;
    const size = horizontal ? box.width : box.height;
    const move = (moved: PointerEvent) => {
      setShape(withEdge(from, edge, fromEdge + ((horizontal ? moved.clientX : moved.clientY) - grab) / size));
    };
    const up = (ended: PointerEvent) => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      // A cancelled drag (the browser took the gesture) puts the part back as it was.
      if (ended.type === 'pointercancel') setShape(null);
      else commit(latest.current);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };

  const nudge = (edge: Edge) => (event: ReactKeyboardEvent<HTMLElement>) => {
    const horizontal = edge === 'left' || edge === 'right';
    const keys = horizontal ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const step = (event.shiftKey ? STEP : FINE_STEP) * (event.key === keys[0] ? -1 : 1);
    const current = latest.current;
    const next = withEdge(current, edge, edgeAt(current, edge) + step);
    begin();
    setShape(next);
    latest.current = next;
    if (commitTimer.current) clearTimeout(commitTimer.current);
    commitTimer.current = setTimeout(() => commit(latest.current), 500);
  };

  return (
    <div
      className={['moss-picture-area', view.hover && 'comment-decorator-hover', view.active && 'comment-highlight-active'].filter(Boolean).join(' ')}
      data-comment-area={view.id}
      data-comment-color={view.color}
      style={pct(area)}
    >
      <Lines />
      {editable
        ? (['top', 'bottom', 'left', 'right'] as const).map((edge) => (
          <span
            key={edge}
            role="slider"
            tabIndex={0}
            aria-label={'The ' + edge + ' edge of the part this comment is on'}
            aria-orientation={edge === 'left' || edge === 'right' ? 'horizontal' : 'vertical'}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(edgeAt(area, edge) * 100)}
            className="moss-picture-area-edge"
            data-area-edge={edge}
            data-area-edge-armed={armed === edge ? '' : undefined}
            data-comment-entry=""
            onPointerDown={drag(edge)}
            onKeyDown={nudge(edge)}
            onClick={(event) => event.stopPropagation()}
          />
        ))
        : null}
    </div>
  );
}

/** Waits on the picture after Add comment: a click is the whole picture, a drag an area; Escape or a press elsewhere stops. */
function PickLayer({ nodeKey, layer }: { nodeKey: string; layer: RefObject<HTMLDivElement | null> }): JSX.Element {
  const [editor] = useLexicalComposerContext();
  const pad = useRef<HTMLDivElement>(null);
  const store = useStore();
  const words = () => {
    const noteId = painterOf(editor)?.docId;
    return noteId ? { store, noteId } : undefined;
  };
  const [drawn, setDrawn] = useState<PictureArea | null>(null);
  // Unsent words on a part of the picture shown: the keyboard pick starts there, so Enter reopens them on their part.
  const [keyboard, setKeyboard] = useState<PictureArea | null>(() => {
    const noteId = painterOf(editor)?.docId;
    return noteId ? partWithWords(store, noteId, nodeKey, shownPicture(editor, nodeKey)) : null;
  });
  // A pick whose picture goes (the note closed, the switch turned off) ends, keeping nothing. Checked a task later, so
  // a remount (StrictMode's) keeps it.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      queueMicrotask(() => {
        if (!alive.current) cancelPick(editor, nodeKey);
      });
    };
  }, [editor, nodeKey]);

  useEffect(() => {
    pad.current?.focus({ preventScroll: true });
    const away = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !pad.current?.contains(event.target)) cancelPick(editor);
    };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [editor, nodeKey]);

  const at = (event: { clientX: number; clientY: number }, box: DOMRect): [number, number] =>
    [clamp((event.clientX - box.left) / box.width, 0, 1), clamp((event.clientY - box.top) / box.height, 0, 1)];

  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const box = layer.current?.getBoundingClientRect();
    if (!box || box.width === 0 || box.height === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    pickBegins(editor);
    const start = at(event, box);
    const origin = [event.clientX, event.clientY];
    const slop = DRAG_SLOP[event.pointerType] ?? 6;
    let dragging = false;
    let last: PictureArea | null = null;
    const move = (moved: PointerEvent) => {
      if (!dragging && Math.hypot(moved.clientX - origin[0]!, moved.clientY - origin[1]!) < slop) return;
      dragging = true;
      last = between(start, at(moved, box));
      setDrawn(last);
    };
    const end = (ended: PointerEvent) => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', end);
      target.removeEventListener('pointercancel', end);
      if (ended.type === 'pointercancel') {
        setDrawn(null);
        return;
      }
      const area = dragging && last ? coerceArea(last) : null;
      // The press's click comes after the layer is gone and would land on the picture, where moss opens a thread
      // already on it (CommentUIWrapper's click handler on the editor root) over the comment box opening now.
      swallowNextClick();
      // A drag too small to hold an area is a click: the whole picture.
      finishPick(editor, area, words());
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', end);
    target.addEventListener('pointercancel', end);
  };

  const key = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelPick(editor);
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      finishPick(editor, keyboard ? coerceArea(keyboard) : null, words());
      return;
    }
    if (!event.key.startsWith('Arrow')) return;
    event.preventDefault();
    event.stopPropagation();
    pickBegins(editor);
    setKeyboard((current) => (current ? stepped(current, event.key, event.shiftKey, event.altKey ? FINE_STEP : STEP) : KEYBOARD_START));
  };

  const shown = drawn ?? keyboard;
  return (
    <div
      ref={pad}
      role="application"
      tabIndex={0}
      aria-label="Comment on this picture: click for the whole picture, or drag over a part. With the keyboard, arrow keys pick a part and Shift and arrow keys size it; Enter comments on the part shown, or on the whole picture when none is. Escape stops."
      className="moss-picture-area-pick"
      data-picture-area-pick=""
      data-comment-entry=""
      onPointerDown={down}
      onKeyDown={key}
      onClick={(event) => event.stopPropagation()}
    >
      {shown ? <DraftBox area={shown} /> : null}
    </div>
  );
}
