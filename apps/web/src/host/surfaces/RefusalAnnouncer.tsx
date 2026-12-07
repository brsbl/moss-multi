// The input-refusal notice (A§19 `data-input-refusal`): one polite live region, always mounted so screen readers
// hear each refusal. A refusal shows as Moss's floating bottom notice (the recipe of its Trash notice), at its
// content's width, floating at the bottom of the pane over the note, so the note never moves and its title is never
// covered (the form of the pane's bottom region on later layers). Over a note in Trash it stands above Moss's own Trash
// notice (bottom 32 px), 8 px clear of it.
import { INPUT_REFUSAL_ATTR } from '@moss-multi/protocol/dom-contract';
import { useSyncExternalStore, type ReactNode } from 'react';
import { refusalMessage, subscribeRefusal } from '../refusal.ts';

export function RefusalAnnouncer({ aboveTrash = false }: { aboveTrash?: boolean }): ReactNode {
  const message = useSyncExternalStore(subscribeRefusal, refusalMessage, () => '');
  return (
    <div
      {...{ [INPUT_REFUSAL_ATTR]: '' }}
      role="status"
      aria-live="polite"
      className={`pointer-events-none absolute ${aboveTrash ? 'bottom-20' : 'bottom-6'} left-1/2 z-40 flex w-max max-w-[calc(100%-2rem)] -translate-x-1/2 justify-center`}
    >
      {message ? (
        <div className="pointer-events-auto flex max-w-full items-center rounded-lg border border-border-subtle/50 bg-surface-raised-card px-4 py-2.5 shadow-floating backdrop-blur-sm">
          <span className="min-w-0 text-xs text-ink-muted">{message}</span>
        </div>
      ) : null}
    </div>
  );
}
