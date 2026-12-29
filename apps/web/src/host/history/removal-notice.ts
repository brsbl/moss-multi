// Someone else removed words this person was typing (A§14): Moss's feedback pill says who, and its Restore puts the
// removed words back where they were, as this person's own edit. One pill per run of removals, never for this
// person's own; a run that turned out to remove nothing (an undo, a block changed into another kind) takes its pill
// back. Missing or dismissing the pill loses nothing: the same deletion event is in Version history, which shows a dot.
import type { RemovalBroadcast } from '@moss-multi/protocol/sync';
import { myPrincipalId } from '../comments/people.ts';
import { showActionFeedback, withdrawActionFeedback } from '../collab/feedback.ts';
import { sessionFetch } from '../session-fetch.ts';
import { refreshHistoryDot } from './history-dot.ts';
import { liveEditorOf, RESTORE_LABEL, restorePassage, undoIn, type RestorablePassage } from './restore-passage.ts';

/** The pill stays this long: long enough to read a name and reach Restore. */
export const REMOVAL_NOTICE_MS = 8_000;

interface Shown {
  message: string;
  settled: boolean;
  kept: boolean;
  /** Restore was pressed before the run settled: it runs once the event exists. */
  wanted: boolean;
}

const shown = new Map<string, Map<string, Shown>>();

const shownOf = (docId: string) => {
  let map = shown.get(docId);
  if (!map) shown.set(docId, (map = new Map()));
  return map;
};

/** The pill's sentence. */
export function removalMessage(name: string, whole: boolean): string {
  return whole ? name + ' deleted this line' : name + ' deleted what you were typing';
}

const docUrl = (docId: string) => '/api/docs/' + encodeURIComponent(docId);

interface RemovalShape {
  id: string;
  passages: (RestorablePassage & { restoredBy?: string })[];
  restored: { passage: number }[];
}

async function fetchRemoval(docId: string, id: string): Promise<RemovalShape | null> {
  const response = await sessionFetch(docUrl(docId) + '/removals/' + encodeURIComponent(id), { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } });
  if (!response.ok) return null;
  const json = (await response.json().catch(() => ({}))) as { removal?: RemovalShape };
  return json.removal ?? null;
}

/** Records on the server that passage index of event id was restored, so History says so. */
export async function noteRestored(docId: string, id: string, passage: number): Promise<void> {
  await sessionFetch(docUrl(docId) + '/removals/' + encodeURIComponent(id) + '/restored', {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ passage }),
  }).catch(() => undefined);
}

/**
 * Restores the passages of event id that are not restored yet (only passage, when given) into the open note's live
 * editor, then confirms in the pill with Undo. False when there is no live editor or no such event.
 */
export async function restoreRemoval(docId: string, id: string, only?: number): Promise<boolean> {
  const editor = liveEditorOf(docId);
  const removal = editor ? await fetchRemoval(docId, id) : null;
  if (!editor || !removal) {
    showActionFeedback(docId, { type: 'error', message: 'This could not be restored.' });
    return false;
  }
  const done = new Set(removal.restored.map((entry) => entry.passage));
  const indexes = removal.passages.map((_, index) => index).filter((index) => (only === undefined ? !done.has(index) : index === only));
  // Last first, so each one's place is still where the note says it was.
  let any = false;
  for (const index of [...indexes].reverse()) {
    if (!restorePassage(editor, removal.passages[index]!)) continue;
    any = true;
    void noteRestored(docId, id, index);
  }
  if (!any) {
    showActionFeedback(docId, { type: 'error', message: 'This could not be restored.' });
    return false;
  }
  showActionFeedback(docId, { type: 'success', message: 'Restored', action: { label: 'Undo', onClick: () => undoIn(editor) } });
  return true;
}

/** A removal broadcast for docId, as this tab hears it. */
export function heardRemoval(docId: string, event: RemovalBroadcast): void {
  const me = myPrincipalId();
  const runs = shownOf(docId);
  if (event.t === 'removal') {
    if (!me || event.by === me || !event.typing.includes(me) || runs.has(event.id)) return;
    const entry: Shown = { message: removalMessage(event.name, event.whole), settled: false, kept: false, wanted: false };
    runs.set(event.id, entry);
    showActionFeedback(docId, {
      type: 'success',
      message: entry.message,
      durationMs: REMOVAL_NOTICE_MS,
      action: {
        label: RESTORE_LABEL,
        onClick: () => {
          withdrawActionFeedback(docId, entry.message);
          if (entry.settled) void restoreRemoval(docId, event.id);
          else entry.wanted = true;
        },
      },
    });
    return;
  }
  const entry = runs.get(event.id);
  if (!entry) return;
  entry.settled = true;
  entry.kept = event.kept;
  if (!event.kept) {
    // The words came back within the run: nothing was lost, so nothing is said.
    withdrawActionFeedback(docId, entry.message);
    runs.delete(event.id);
    return;
  }
  void refreshHistoryDot(docId);
  if (entry.wanted) void restoreRemoval(docId, event.id);
}
