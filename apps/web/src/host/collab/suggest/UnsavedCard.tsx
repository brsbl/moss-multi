// What a closed suggestion could not keep (docs/design/suggestions.md §5 refusal path), as a card in the pane's bottom
// region (T9.41). Each closed suggestion's text is its own payload with Copy, Show text and Dismiss; it stays until
// that payload is dismissed, whatever else the pane shows meanwhile, and nothing here applies it to the note. Text a
// comment thread could not keep (comments.md §12, host/comments/held.ts) is offered back in the same card, each text
// a payload of its own; nothing here puts it into a thread.
import { COMMENT_HELD_ATTR, SUGGEST_UNSAVED_ATTR, UNSENT_HANDBACK_ATTR } from '@moss-multi/protocol/dom-contract';
import type { HandBackReason } from '@moss-multi/protocol/unsent';
import { AlertTriangle } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Banner } from '../../../../../../packages/ui/src/Banner.tsx';
import { dismissHeld, heldNotice, shownText, useHeld, type HeldText } from '../../comments/held.ts';
import { NOTICE_ACTION, NOTICE_DISMISS } from '../../notice-stack.ts';
import { dismissHandBack, type HandBack } from '../unsent/handback.ts';
import { useShownHandBacks } from '../unsent/shown.ts';
import { dismissUnsaved, useNoSuggestionRoom, useUnsaved, type UnsavedPayload } from './mode.ts';
import { noRoomNotice } from './notices.ts';

type Copy = 'idle' | 'copied' | 'failed';

const textOf = (payload: UnsavedPayload): string => payload.blocks.join('\n\n');

/**
 * One payload's actions: Copy (said only once the clipboard took it), Show text, and Dismiss, which drops only it.
 * A press leaves an open comment thread and the keyboard where they are (NoticeStack, comments.md §12).
 */
function PayloadActions({ text, onDismiss, copy, onCopy, shown, onShow, copyLabel }: {
  text: string; onDismiss: () => void; copy: Copy; onCopy: (copy: Copy) => void; shown: boolean; onShow: (shown: boolean) => void;
  copyLabel: string;
}): ReactNode {
  const failed = () => {
    onCopy('failed');
    onShow(true);
  };
  return (
    <>
      <button
        type="button"
        className={NOTICE_ACTION}
        onClick={() => {
          const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
          if (!clipboard) {
            failed();
            return;
          }
          clipboard.writeText(text).then(() => onCopy('copied'), failed);
        }}
      >
        {copy === 'copied' ? 'Copied' : copyLabel}
      </button>
      <button type="button" aria-expanded={shown} className={NOTICE_ACTION} onClick={() => onShow(!shown)}>
        {shown ? 'Hide text' : 'Show text'}
      </button>
      <button type="button" className={NOTICE_DISMISS} onClick={onDismiss}>
        Dismiss
      </button>
    </>
  );
}

/** A payload's full text as typed, selectable so it can be copied by hand when the clipboard refuses; `refused` says so. */
function PayloadText({ text, refused }: { text: string; refused: boolean }): ReactNode {
  return (
    <>
      {refused ? <p role="alert" className="mb-1 text-xs text-ink-muted">Couldn’t copy. Select the text to copy it.</p> : null}
      <pre className="max-h-40 w-full max-w-xl select-text overflow-auto whitespace-pre-wrap break-words rounded bg-surface-canvas px-2 py-1.5 font-sans text-xs text-ink-default">
        {text}
      </pre>
    </>
  );
}

const timeOf = (at: number): string => new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/** Copy and Show text state is per payload; a held text's key keeps it apart from a suggestion's. */
const heldKey = (entry: HeldText): string => `held:${entry.id}`;
const payloadKey = (payload: UnsavedPayload): string => `suggestion:${payload.id}`;
const backKey = (entry: HandBack): string => `unsent:${entry.id}`;
const backText = (entry: HandBack): string => entry.blocks.join('\n\n');

/** Why words typed before Moss closed could not be sent (A§10.6), in the note's name. */
const backCopy: Record<HandBackReason, (title: string) => string> = {
  deleted: (title) => `${title} was deleted, so what you typed in it earlier was not saved.`,
  revoked: (title) => `You can no longer edit ${title}, so what you typed in it earlier was not saved.`,
  full: (title) => `${title} is at its size limit, so what you typed in it earlier was not saved.`,
  outdated: (title) => `Moss was updated, so what you typed in ${title} earlier could not be sent. Copy it to add it back in.`,
  unresolved: (title) => `What you typed in ${title} earlier no longer fits the note, so it was not saved.`,
  suggestion: (title) => `What you suggested in ${title} before Moss closed was not sent.`,
};
const named = (entry: HandBack): string => (entry.title ? `“${entry.title}”` : 'an untitled note');
const handBackNotice = (entry: HandBack): string => {
  const text = backCopy[entry.reason](named(entry));
  return text.charAt(0).toUpperCase() + text.slice(1);
};

export function UnsavedCard({ docId, extra }: { docId: string; extra?: ReactNode }): ReactNode {
  const payloads = useUnsaved(docId);
  const held = useHeld(docId);
  const full = useNoSuggestionRoom(docId);
  const back = useShownHandBacks(docId);
  const [copies, setCopies] = useState<Record<string, Copy>>({});
  const [shown, setShown] = useState<Record<string, boolean>>({});
  if (payloads.length === 0 && held.length === 0 && back.length === 0 && !full) return null;
  const copyOf = (key: string): Copy => copies[key] ?? 'idle';
  const actions = (key: string, text: string, onDismiss: () => void, copyLabel: string): ReactNode => (
    <PayloadActions
      text={text}
      onDismiss={onDismiss}
      copy={copyOf(key)}
      copyLabel={copyLabel}
      onCopy={(copy) => setCopies((all) => ({ ...all, [key]: copy }))}
      shown={shown[key] ?? false}
      onShow={(next) => setShown((all) => ({ ...all, [key]: next }))}
    />
  );
  const heldActions = (entry: HeldText, copyLabel: string): ReactNode =>
    actions(heldKey(entry), shownText(entry.text), () => dismissHeld(docId, entry.id), copyLabel);
  const icon = <AlertTriangle aria-hidden className="h-3.5 w-3.5 shrink-0 text-accent-terracotta/80" />;

  // What one note kept on the device could not send, and nothing else: its own sentence.
  if (back.length === 1 && held.length === 0 && payloads.length === 0 && !full) {
    const only = back[0];
    const key = backKey(only);
    const detail = shown[key] ? <PayloadText text={backText(only)} refused={copyOf(key) === 'failed'} /> : undefined;
    return (
      <Banner
        {...{ [SUGGEST_UNSAVED_ATTR]: '', [UNSENT_HANDBACK_ATTR]: only.reason, role: 'alert' }}
        icon={icon}
        action={<>{actions(key, backText(only), () => void dismissHandBack(only.id), 'Copy what wasn’t saved')}{extra}</>}
        detail={detail}
      >
        {handBackNotice(only)}
      </Banner>
    );
  }

  // One text a comment thread could not keep, and nothing else: its own sentence.
  if (held.length === 1 && payloads.length === 0 && back.length === 0 && !full) {
    const only = held[0];
    const key = heldKey(only);
    const detail = shown[key] ? <PayloadText text={shownText(only.text)} refused={copyOf(key) === 'failed'} /> : undefined;
    return (
      <Banner {...{ [SUGGEST_UNSAVED_ATTR]: '', [COMMENT_HELD_ATTR]: only.kind, role: 'alert' }} icon={icon} action={<>{heldActions(only, 'Copy what wasn’t saved')}{extra}</>} detail={detail}>
        {heldNotice(only)}
      </Banner>
    );
  }

  const message = full
    ? noRoomNotice(full === 'room' ? null : full, payloads.length + held.length + back.length > 0)
    : held.length > 0 || back.length > 0
      ? 'Some of what you typed was not saved.'
      : payloads.length > 1
        ? `${payloads.length} suggestions were closed while you typed, so those changes were not saved.`
        : 'This suggestion was closed while you typed, so your last changes were not saved.';
  const attrs = { [SUGGEST_UNSAVED_ATTR]: '', role: 'alert' };
  const dropPayload = (payload: UnsavedPayload) => () => dismissUnsaved(docId, payload.id);
  if (payloads.length === 0 && held.length === 0 && back.length === 0) {
    const dismiss = <button type="button" className={NOTICE_DISMISS} onClick={() => dismissUnsaved(docId)}>Dismiss</button>;
    return <Banner {...attrs} icon={icon} action={<>{dismiss}{extra}</>}>{message}</Banner>;
  }
  if (payloads.length === 1 && held.length === 0 && back.length === 0) {
    const only = payloads[0];
    const key = payloadKey(only);
    const detail = shown[key] ? <PayloadText text={textOf(only)} refused={copyOf(key) === 'failed'} /> : undefined;
    return <Banner {...attrs} icon={icon} action={<>{actions(key, textOf(only), dropPayload(only), 'Copy what wasn’t saved')}{extra}</>} detail={detail}>{message}</Banner>;
  }
  const list = (
    <ul className="flex flex-col gap-1.5">
      {payloads.map((payload, index) => {
        const key = payloadKey(payload);
        return (
          <li key={key} className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="text-ink-faint">Suggestion {index + 1} · {timeOf(payload.at)}</span>
              {actions(key, textOf(payload), dropPayload(payload), 'Copy')}
            </div>
            {shown[key] ? <PayloadText text={textOf(payload)} refused={copyOf(key) === 'failed'} /> : null}
          </li>
        );
      })}
      {held.map((entry) => {
        const key = heldKey(entry);
        return (
          <li key={key} {...{ [COMMENT_HELD_ATTR]: entry.kind }} className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="text-ink-faint">{entry.kind === 'reply' ? 'Reply' : entry.kind === 'edit' ? 'Comment edit' : 'Comment'} · {timeOf(entry.at)}</span>
              {heldActions(entry, 'Copy')}
            </div>
            {shown[key] ? (
              <>
                <p className="text-xs text-ink-muted">{heldNotice(entry)}</p>
                <PayloadText text={shownText(entry.text)} refused={copyOf(key) === 'failed'} />
              </>
            ) : null}
          </li>
        );
      })}
      {back.map((entry) => {
        const key = backKey(entry);
        return (
          <li key={key} {...{ [UNSENT_HANDBACK_ATTR]: entry.reason }} className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="text-ink-faint">{named(entry)} · {timeOf(entry.at)}</span>
              {actions(key, backText(entry), () => void dismissHandBack(entry.id), 'Copy')}
            </div>
            {shown[key] ? (
              <>
                <p className="text-xs text-ink-muted">{handBackNotice(entry)}</p>
                <PayloadText text={backText(entry)} refused={copyOf(key) === 'failed'} />
              </>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
  return <Banner {...attrs} icon={icon} action={extra} detail={list}>{message}</Banner>;
}
