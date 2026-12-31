// The pane's notices (T9.41): one place decides which card leads the pane's bottom region, so the connection (T9.40),
// a closed suggestion's unsaved text, a peer's restore and an update never stack up as competing cards. One card
// leads (notice-stack.ts's precedence); what it hides stays reachable from it, and every payload stays in its own store
// until it is dismissed there, whatever the pane shows meanwhile.
import { BOTTOM_REGION_ATTR, KEEPS_THREAD_ATTR, NOTICE_BAND_ATTR } from '@moss-multi/protocol/dom-contract';
import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { RestoreNoticeBand } from '../history/HistoryView.tsx';
import { arrangeNotices, classifyConnectionNotice, NOTICE_ACTION, standAboveTrashNotice } from '../notice-stack.ts';
import { useHeld } from '../comments/held.ts';
import { KeptPhotosCard } from '../sheet/KeptPhotosCard.tsx';
import { RefusalAnnouncer, useRefusalMessage } from '../surfaces/RefusalAnnouncer.tsx';
import { BOTTOM_REGION, keepCaretInNote } from './bottom-row.ts';
import { NoticeCard, PendingCue, useNotice } from './ConnectionNotice.tsx';
import { useCue } from './connection.ts';
import { useRestoreNotice } from './restore-notice.ts';
import { useNoSuggestionRoom, useUnsaved } from './suggest/mode.ts';
import { UnsavedCard } from './suggest/UnsavedCard.tsx';
import { useShownHandBacks } from './unsent/shown.ts';

/** A lead's disclosure of a card it hides: pressed, the card shows just above it. */
function Disclose({ open, onToggle, children }: { open: boolean; onToggle: () => void; children: ReactNode }): ReactNode {
  return <button type="button" aria-expanded={open} className={NOTICE_ACTION} onClick={onToggle}>{children}</button>;
}

/**
 * The notices of `docId`'s pane, top to bottom: a card the lead discloses, the lead, then the pending-write cue while
 * no connection notice stands in for it. With Moss's own Trash notice showing (`trashNotice`), that is the note's
 * terminal notice, and unsaved text leads above it.
 *
 * A press or a drag anywhere inside them keeps an open comment thread and what is typed in it (comments.md §12): their
 * container carries the keeps-thread marker, and a press on a button there leaves the keyboard where it is, while text
 * takes a drag as a selection. It lays out nothing itself (display: contents), wherever the stack is drawn.
 */
export function NoticeStack({ docId, trashNotice = false }: { docId: string; trashNotice?: boolean }): ReactNode {
  const notice = useNotice(docId);
  const cue = useCue(docId);
  const payloads = useUnsaved(docId);
  // Text a comment thread could not keep is offered back in the same card (comments.md §12).
  const held = useHeld(docId);
  const noRoom = useNoSuggestionRoom(docId);
  // Words a closed tab kept on this device that could not be sent (A§10.6).
  const back = useShownHandBacks(docId);
  const restore = useRestoreNotice(docId);
  // What the reader opened, for this note only: another note starts closed, and its payloads are all still there.
  const [opened, setOpened] = useState<{ docId: string; recover: boolean; restore: boolean }>({ docId, recover: false, restore: false });
  const open = opened.docId === docId ? opened : { docId, recover: false, restore: false };
  const toggle = (which: 'recover' | 'restore') => setOpened({ ...open, [which]: !open[which] });
  const arranged = arrangeNotices({
    ...classifyConnectionNotice(notice),
    unsaved: payloads.length > 0 || held.length > 0 || back.length > 0 || noRoom !== null,
    restore: restore !== null,
    trashNotice,
  });
  // Recovery is offered only for text this window really holds.
  const offered = payloads.length + held.length + back.length;
  const recover = arranged.recover && offered > 0;
  const extra = recover || arranged.restoreDetails ? (
    <>
      {recover ? <Disclose open={open.recover} onToggle={() => toggle('recover')}>Recover unsaved text ({offered})</Disclose> : null}
      {arranged.restoreDetails ? <Disclose open={open.restore} onToggle={() => toggle('restore')}>Restore details</Disclose> : null}
    </>
  ) : undefined;
  const lead = (() => {
    switch (arranged.lead) {
      case 'terminal':
      case 'outage':
      case 'update':
        return notice ? <NoticeCard docId={docId} notice={notice} extra={extra} /> : null;
      case 'unsaved':
        return <UnsavedCard docId={docId} extra={extra} />;
      case 'restore':
        return <RestoreNoticeBand docId={docId} />;
      default:
        return null;
    }
  })();
  return (
    <div {...{ [KEEPS_THREAD_ATTR]: '' }} className="contents" onMouseDown={keepCaretInNote}>
      {recover && open.recover ? <UnsavedCard docId={docId} /> : null}
      {arranged.restoreDetails && open.restore ? <RestoreNoticeBand docId={docId} /> : null}
      {lead}
      {trashNotice ? null : <KeptPhotosCard docId={docId} />}
      {notice === null && cue !== 'hidden' ? <PendingCue docId={docId} cue={cue} /> : null}
    </div>
  );
}

/**
 * The pane's band under the top bar, in flow and zero-height, holding nothing visible. Where the pane has no bottom
 * region of its own (no note bound, or a note in Trash) it floats one at the bottom, above a Trash notice if one
 * shows: an ended session's notice with no note bound, the input refusals when `refusals` (T9.35), and the notices of
 * a note in Trash (`trashed`, its id) other than the Trash notice itself.
 */
export function NoticeBand({ docId, refusals = docId === null, trashed = null }: { docId: string | null; refusals?: boolean; trashed?: string | null }) {
  const notice = useNotice(docId);
  // A refusal showing re-renders this, so the region stands above a Trash notice that appeared since.
  useRefusalMessage();
  const floating = docId === null && notice;
  // With no note bound, words of notes no pane holds still show here (A§10.6).
  const orphans = useShownHandBacks(null).length > 0 && docId === null && !trashed;
  return <div {...{ [NOTICE_BAND_ATTR]: '' }} className="shrink-0">
    {floating || refusals || trashed ? (
      <div {...{ [BOTTOM_REGION_ATTR]: '' }} ref={(el) => standAboveTrashNotice(el)} className={BOTTOM_REGION}>
        {refusals ? <RefusalAnnouncer /> : null}
        {trashed ? <NoticeStack docId={trashed} trashNotice /> : null}
        {floating ? <NoticeCard docId={null} notice={notice} /> : null}
      </div>
    ) : null}
    {/* With no note open, words offered back stand where Moss's own bottom toast does: fixed at the window's bottom
        centre, above a notes panel that overlays the canvas on a phone. */}
    {orphans ? createPortal(
      <div {...{ [BOTTOM_REGION_ATTR]: '' }} ref={(el) => standAboveTrashNotice(el)} className={BOTTOM_REGION} style={{ position: 'fixed', zIndex: 50 }}>
        <UnsavedCard docId="" />
      </div>,
      document.body,
    ) : null}
  </div>;
}
