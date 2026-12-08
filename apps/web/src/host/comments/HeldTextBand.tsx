// What a comment thread could not keep (held.ts), in the pane's notice band, in the look of the refusal notice: one
// sentence, Copy and Dismiss, and the text itself so it can also be selected by hand. Nothing here writes to a thread.
import { COMMENT_HELD_ATTR } from '@moss-multi/protocol/dom-contract';
import { useState, type ReactNode } from 'react';
import { dismissHeld, heldNotice, shownText, useHeld } from './held.ts';

/** Neither control takes the focus, so the keyboard stays in the reply box the person may paste into. */
const keepFocus = (event: { preventDefault(): void }) => event.preventDefault();

export function HeldTextBand({ docId }: { docId: string | null }): ReactNode {
  const held = useHeld(docId);
  const [copied, setCopied] = useState<number | null>(null);
  if (!docId || held.length === 0) return null;
  return held.map((entry) => {
    const text = shownText(entry.text);
    return (
      <div
        key={entry.id}
        {...{ [COMMENT_HELD_ATTR]: entry.kind }}
        role="alert"
        className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border-subtle bg-surface-raised-card px-4 py-2 text-xs text-ink-default"
      >
        <span className="min-w-0 basis-full sm:flex-1 sm:basis-auto">{heldNotice(entry)}</span>
        <button
          type="button"
          className="underline"
          onMouseDown={keepFocus}
          onClick={() => {
            const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
            void clipboard?.writeText(text).then(() => setCopied(entry.id), () => setCopied(null));
          }}
        >
          {copied === entry.id ? 'Copied' : 'Copy what wasn’t saved'}
        </button>
        <button type="button" className="underline opacity-80" onMouseDown={keepFocus} onClick={() => dismissHeld(docId, entry.id)}>
          Dismiss
        </button>
        <pre className="max-h-24 basis-full select-text overflow-auto whitespace-pre-wrap break-words font-sans text-ink-muted">{text}</pre>
      </div>
    );
  });
}
