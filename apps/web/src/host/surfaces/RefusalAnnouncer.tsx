// The input-refusal notice (A§19 `data-input-refusal`): one polite live region, always mounted so screen readers
// hear each refusal. A refusal shows as Moss's floating bottom notice (the recipe of its Trash notice), at its
// content's width, floating at the bottom of the pane over the note, so the note never moves and its title is never
// covered (the form of the pane's bottom region on later layers). While Moss's docked editing toolbar shows over the
// pane it stands 8 px above it; over a note in Trash it stands above Moss's own Trash notice (bottom 32 px).
import { INPUT_REFUSAL_ATTR } from '@moss-multi/protocol/dom-contract';
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { refusalMessage, subscribeRefusal } from '../refusal.ts';

/** The notice's bottom (Tailwind bottom-6), the gap it keeps above the docked toolbar, and its place over Trash. */
const BOTTOM_PX = 24;
const GAP_PX = 8;
const ABOVE_TRASH_PX = 80;

/** How far above the pane's bottom the top of Moss's docked toolbar over `pane` stands, or 0 when none shows. */
function toolbarTop(pane: Element): number {
  const box = pane.getBoundingClientRect();
  for (const bar of document.querySelectorAll<HTMLElement>('[data-toolbar-note][data-floating-selection-toolbar]')) {
    // Moss's selection toolbar carries the same marks but is placed by its top, beside the selection; only the docked
    // toolbar, at the bottom, lifts the notice.
    if (bar.style.top) continue;
    const rect = bar.getBoundingClientRect();
    const middle = rect.left + rect.width / 2;
    if (rect.height > 0 && middle >= box.left && middle <= box.right) return Math.max(0, box.bottom - rect.top);
  }
  return 0;
}

export function RefusalAnnouncer({ aboveTrash = false }: { aboveTrash?: boolean }): ReactNode {
  const message = useSyncExternalStore(subscribeRefusal, refusalMessage, () => '');
  const region = useRef<HTMLDivElement | null>(null);
  const [toolbar, setToolbar] = useState(0);
  // Only while a refusal shows: the toolbar comes and goes with the editor's focus.
  useLayoutEffect(() => {
    const pane = region.current?.parentElement;
    if (!message || !pane) return;
    const measure = () => setToolbar(toolbarTop(pane));
    measure();
    const observer = new MutationObserver(measure);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [message]);
  const base = aboveTrash ? ABOVE_TRASH_PX : BOTTOM_PX;
  const bottom = message && toolbar ? Math.max(base, toolbar + GAP_PX) : base;
  return (
    <div
      ref={region}
      {...{ [INPUT_REFUSAL_ATTR]: '' }}
      role="status"
      aria-live="polite"
      className="pointer-events-none absolute left-1/2 z-40 flex w-max max-w-[calc(100%-2rem)] -translate-x-1/2 justify-center"
      style={{ bottom }}
    >
      {message ? (
        <div className="pointer-events-none flex max-w-full items-center rounded-lg border border-border-subtle/50 bg-surface-raised-card px-4 py-2.5 shadow-floating backdrop-blur-sm">
          <span className="min-w-0 text-xs text-ink-muted">{message}</span>
        </div>
      ) : null}
    </div>
  );
}
