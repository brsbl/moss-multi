// A picture the note names before its file reaches the server (an agent writes the note, then uploads; deviation 51).
// When the picture fails to load, its place shows a loading shape at once and the server is asked whether the file is
// there yet, after longer gaps, for about two minutes by the clock; then moss's "could not be found". The file arriving
// in that time is downloaded once, behind the shape, and the picture shows when it has loaded. A file the server holds
// but that still does not load (damaged, or its bytes missing) shows the message after that one download. Any answer
// but "not there yet", or a picture that is not the note's upload, shows the message at once.
//
// The asks are shared: one at a time per file, at most CHECKS_AT_ONCE in all, the pictures near the screen first.
import { useCallback, useEffect, useRef, useState, type JSX, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { BlockNodeShell } from '@moss-desktop/renderer/editor/components/block-node-primitives';
import { anySignal, heldRead } from '@moss-multi/host/leave';
import { parseWebAssetUrl } from '@moss-multi/host/media/web-asset-url';
import { refreshCarousel } from '@moss-multi/host/media/picture-touch';

/** The waits between asks; the whole wait is ARRIVAL_MS by the clock, a slow answer included. */
export const ARRIVAL_GAPS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000];
export const ARRIVAL_MS = 120_000;
/** The longest one ask may take. */
const ASK_MS = 15_000;
/** How many asks may be out at once, across the page. */
export const CHECKS_AT_ONCE = 3;
/** How far off the screen a picture still counts as near it. */
const NEAR_PX = 600;

/** What one ask's answer means: the file is there, not yet, or will not come. */
export function arrivalOf(status: number | 'offline'): 'arrived' | 'not-yet' | 'missing' {
  if (status === 'offline' || status === 404) return 'not-yet';
  return status >= 200 && status < 400 ? 'arrived' : 'missing';
}

type Answer = ReturnType<typeof arrivalOf>;
interface Waiter { near: () => boolean; timeoutMs: number; done: (answer: Answer) => void }
interface Check { url: string; waiters: Set<Waiter>; controller: AbortController | null }

const checks = new Map<string, Check>();
let running = 0;

function next(): Check | undefined {
  let first: Check | undefined;
  for (const check of checks.values()) {
    if (check.controller) continue;
    first ??= check;
    if ([...check.waiters].some((waiter) => waiter.near())) return check;
  }
  return first;
}

function pump(): void {
  while (running < CHECKS_AT_ONCE) {
    const check = next();
    if (!check) return;
    const controller = new AbortController();
    check.controller = controller;
    running += 1;
    const timeoutMs = Math.max(...[...check.waiters].map((waiter) => waiter.timeoutMs));
    void heldRead(
      (signal) => {
        const both = signal ? anySignal([signal, controller.signal]) : { signal: controller.signal, release: () => undefined };
        return fetch(check.url, { method: 'HEAD', credentials: 'same-origin', cache: 'no-store', signal: both.signal }).finally(both.release);
      },
      async (response) => response.status,
      { timeoutMs },
    ).then((status): Answer => arrivalOf(status), (): Answer => 'not-yet').then((answer) => {
      running -= 1;
      if (checks.get(check.url) === check) checks.delete(check.url);
      if (!controller.signal.aborted) for (const waiter of check.waiters) waiter.done(answer);
      pump();
    });
  }
}

let pumping = false;

/** Starts the next asks once the pictures failing together have all asked, so the nearest go first. */
function schedulePump(): void {
  if (pumping) return;
  pumping = true;
  queueMicrotask(() => {
    pumping = false;
    pump();
  });
}

/** Asks whether `url`'s file is on the server, sharing an ask already out for it; the returned function withdraws. */
export function askArrival(url: string, near: () => boolean, timeoutMs: number, done: (answer: Answer) => void): () => void {
  let check = checks.get(url);
  if (!check) {
    check = { url, waiters: new Set(), controller: null };
    checks.set(url, check);
  }
  const waiter: Waiter = { near, timeoutMs, done };
  const mine = check;
  mine.waiters.add(waiter);
  schedulePump();
  return () => {
    if (!mine.waiters.delete(waiter) || mine.waiters.size > 0) return;
    // Out of the map at once: a picture asking for the same file next starts its own check, not this cancelled one.
    if (checks.get(url) === mine) checks.delete(url);
    mine.controller?.abort();
  };
}

export interface PictureArrival {
  /** True while the picture's place shows the loading shape (PictureLoading). */
  waiting: boolean;
  /** True once the file is there: the shape loads the picture behind it. */
  loading: boolean;
  /** The picture's error, and the hidden download's. */
  failed: () => void;
  /** The hidden download loaded: the picture shows. */
  loaded: () => void;
  /** For the shape: which pictures are near the screen. */
  place: RefObject<HTMLDivElement | null>;
}

/**
 * `reload` asks for the picture again (a new version of its URL); `missing` is moss's "could not be found". A new
 * `src` starts over, and an ask still out for the old one changes nothing.
 */
export function usePictureArrival(src: string, reload: () => void, missing: () => void): PictureArrival {
  const [phase, setPhase] = useState<'shown' | 'waiting' | 'loading'>('shown');
  const place = useRef<HTMLDivElement | null>(null);
  const latest = useRef({ reload, missing });
  latest.current = { reload, missing };
  const run = useRef<{ deadline: number; asks: number; reloaded: boolean; timer: ReturnType<typeof setTimeout> | null; withdraw: (() => void) | null } | null>(null);
  const arrived = useRef(false);
  // The file arrived once for this src: a later error is the picture's own, not a file still on its way.
  const came = useRef(false);

  const stop = useCallback(() => {
    const current = run.current;
    run.current = null;
    if (current?.timer) clearTimeout(current.timer);
    current?.withdraw?.();
  }, []);

  useEffect(() => {
    setPhase('shown');
    came.current = false;
    return stop;
  }, [src, stop]);

  const giveUp = useCallback(() => {
    stop();
    setPhase('shown');
    latest.current.missing();
  }, [stop]);

  const near = useCallback(() => {
    const box = place.current?.getBoundingClientRect();
    return !!box && box.bottom > -NEAR_PX && box.top < window.innerHeight + NEAR_PX;
  }, []);

  const ask = useCallback(() => {
    const current = run.current;
    if (!current) return;
    current.timer = null;
    const left = current.deadline - Date.now();
    if (left <= 0) {
      giveUp();
      return;
    }
    current.withdraw = askArrival(src, near, Math.min(ASK_MS, left), (answer) => {
      if (run.current !== current) return;
      current.withdraw = null;
      if (answer === 'arrived') {
        current.reloaded = true;
        setPhase('loading');
        latest.current.reload();
      } else if (answer === 'missing') {
        giveUp();
      } else {
        const wait = Math.min(ARRIVAL_GAPS[Math.min(current.asks, ARRIVAL_GAPS.length - 1)]!, current.deadline - Date.now());
        current.asks += 1;
        if (wait <= 0) giveUp();
        else current.timer = setTimeout(ask, wait);
      }
    });
  }, [src, near, giveUp]);

  const failed = useCallback(() => {
    if (run.current?.reloaded || came.current || !parseWebAssetUrl(src)) {
      giveUp();
      return;
    }
    if (run.current) return;
    run.current = { deadline: Date.now() + ARRIVAL_MS, asks: 0, reloaded: false, timer: null, withdraw: null };
    setPhase('waiting');
    ask();
  }, [src, ask, giveUp]);

  const loaded = useCallback(() => {
    stop();
    arrived.current = true;
    came.current = true;
    setPhase('shown');
  }, [stop]);

  // A picture that arrived while the full view is open can be swiped to.
  useEffect(() => {
    if (phase !== 'shown' || !arrived.current) return;
    arrived.current = false;
    refreshCarousel();
  }, [phase]);

  return { waiting: phase !== 'shown', loading: phase === 'loading', failed, loaded, place };
}

/**
 * The picture's place while it waits: the picture's rounded shape in moss's soft loading gray (ChartNode's skeleton),
 * pulsing unless motion is turned off, as wide as its cell or the page at 4:3, with the block's selection frame. Its
 * size is not known before the file arrives: the note keeps none, and the server has no record yet. Once the file is
 * there, the picture (`src`) loads hidden behind it.
 */
export function PictureLoading({ arrival, src, nodeKey, selected, onClick, onGapClick }: {
  arrival: PictureArrival;
  src: string;
  nodeKey: string;
  selected: boolean;
  onClick: (event: ReactMouseEvent) => void;
  onGapClick?: (position: 'before' | 'after') => (event: ReactMouseEvent) => void;
}): JSX.Element {
  return (
    <div ref={arrival.place} className="my-6" data-block-decorator-key={nodeKey} onClick={onClick}>
      <div className="mx-auto w-full max-w-canvas-prose">
        <BlockNodeShell selected={selected} beforeLabel="Insert paragraph before image" afterLabel="Insert paragraph after image" onGapClick={onGapClick}>
          <div
            role="img"
            aria-label="Loading picture"
            aria-busy="true"
            data-picture-loading=""
            className="aspect-[4/3] max-h-canvas-image w-full animate-pulse rounded-lg bg-border-default motion-reduce:animate-none"
          />
          {arrival.loading && <img src={src} alt="" hidden onLoad={arrival.loaded} onError={arrival.failed} />}
        </BlockNodeShell>
      </div>
    </div>
  );
}
