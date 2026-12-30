// Someone else removed words this person was typing (A§14): Moss's feedback pill says who, and its Restore puts the
// removed words back where they were, as this person's own edit. One pill per run of removals, never for this
// person's own; a run that turned out to remove nothing (an undo, a block changed into another kind) takes its pill
// back. Missing or dismissing the pill loses nothing: the same deletion event is in Version history, which shows a dot.
import type { RemovalBroadcast } from '@moss-multi/protocol/sync';
import type { LexicalEditor } from 'lexical';
import { getState } from 'yjs';
import { bindingOf } from '../collab/binding-registry.ts';
import { isLanding, subscribeLanding } from '../collab/landing.ts';
import { myPrincipalId } from '../comments/people.ts';
import { showActionFeedback, withdrawActionFeedback } from '../collab/feedback.ts';
import { sessionFetch } from '../session-fetch.ts';
import { liveEditorOf, RESTORE_LABEL, restorePassage, undoIn, type RestorablePassage } from './restore-passage.ts';

/** The pill stays this long: long enough to read a name and reach Restore. */
export const REMOVAL_NOTICE_MS = 8_000;

interface Shown {
  message: string;
  settled: boolean;
  kept: boolean;
}

const shown = new Map<string, Map<string, Shown>>();

const shownOf = (docId: string) => {
  let map = shown.get(docId);
  if (!map) shown.set(docId, (map = new Map()));
  return map;
};

/** The pill's sentence: "Ben deleted this line", with only the noun changing as History's list does. */
export function removalMessage(name: string, whole: boolean, lines = whole ? 1 : 0): string {
  return name + ' deleted ' + (lines > 1 ? 'these lines' : whole ? 'this line' : 'this text');
}

const docUrl = (docId: string) => '/api/docs/' + encodeURIComponent(docId);

interface RemovalShape {
  id: string;
  passages: (RestorablePassage & { restoredBy?: string })[];
  restored: { passage: number }[];
  before: string | null;
}

async function fetchRemoval(docId: string, id: string): Promise<RemovalShape | null> {
  const response = await sessionFetch(docUrl(docId) + '/removals/' + encodeURIComponent(id), { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } });
  if (!response.ok) return null;
  const json = (await response.json().catch(() => ({}))) as { removal?: RemovalShape };
  return json.removal ?? null;
}

const restoredUrl = (docId: string, id: string) => docUrl(docId) + '/removals/' + encodeURIComponent(id) + '/restored';

/**
 * Asks the server to record that passage of event id is being restored, before its words go back: it decides once, so
 * a second press, a second person or words already back in the note get 'already' and nothing is pasted.
 */
export async function claimRestore(docId: string, id: string, passage: number): Promise<'ok' | 'already' | 'failed'> {
  const response = await sessionFetch(restoredUrl(docId, id), {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ passage }),
  }).catch(() => null);
  if (!response) return 'failed';
  if (response.ok) return 'ok';
  return response.status === 409 ? 'already' : 'failed';
}

/** A claimed restore that could not go in: it can be restored again. */
export async function releaseRestore(docId: string, id: string, passage: number): Promise<void> {
  await sessionFetch(restoredUrl(docId, id), {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ passage, undo: true }),
  }).catch(() => undefined);
}

/**
 * Tells the server what a restore put in (this editor's Yjs client and the clocks it wrote), once it is in: the
 * restore stands while any of it is in the note, so an undo, by Cmd+Z or the pill's Undo, frees it.
 */
async function attachRestore(docId: string, id: string, passage: number, items: { client: number; from: number; to: number }): Promise<void> {
  await sessionFetch(restoredUrl(docId, id), {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ passage, items }),
  }).catch(() => undefined);
}

/** This editor's next clock: what a restore writes starts here. */
const clockOf = (editor: LexicalEditor): { client: number; clock: number } | null => {
  const doc = bindingOf(editor)?.doc;
  return doc ? { client: doc.clientID, clock: getState(doc.store, doc.clientID) } : null;
};

/** Resolves once editor's paste has committed and, if it is large, its last batch is in (at most a minute). */
async function landed(editor: LexicalEditor): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (!isLanding(editor)) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, 60_000);
    const stop = subscribeLanding(() => {
      if (!isLanding(editor)) done();
    });
    function done() {
      clearTimeout(timer);
      stop();
      resolve();
    }
  });
}

/** Restores in flight, per note and event: a second press while one runs does nothing. */
const restoring = new Set<string>();

/** What the pill says once Restore is done. */
export const ALREADY_RESTORED = 'Already restored';
export const RESTORED_PART = 'Restored the first part. The rest was too long to keep.';

/**
 * Restores the passages of event id that are not restored yet (only passage, when given) into the open note's live
 * editor, each once the server has recorded it, then confirms in the pill with Undo. False when there is no live
 * editor or no such event, when nothing went in, or while the same restore is already running.
 */
export async function restoreRemoval(docId: string, id: string, only?: number): Promise<boolean> {
  const key = docId + '\n' + id;
  if (restoring.has(key)) return false;
  restoring.add(key);
  try {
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
    let already = indexes.length === 0 ? 1 : 0;
    let cut = false;
    for (const index of [...indexes].reverse()) {
      const claim = await claimRestore(docId, id, index);
      if (claim === 'already') already += 1;
      if (claim !== 'ok') continue;
      const passage = removal.passages[index]!;
      const from = clockOf(editor);
      if (!restorePassage(editor, passage, removal.before)) {
        void releaseRestore(docId, id, index);
        continue;
      }
      const { client: start, clock: fromClock } = from ?? { client: -1, clock: 0 };
      // The paste's edit reaches the Y.Doc after its update commits; a large one lands in batches, and is told once
      // its last batch is in.
      // Each passage lands before the next starts, so each restore's range is its own words only.
      await landed(editor);
      const to = clockOf(editor);
      if (from && to && to.client === start && to.clock > fromClock) void attachRestore(docId, id, index, { client: start, from: fromClock, to: to.clock });
      any = true;
      cut ||= passage.cut === true;
    }
    if (!any) {
      showActionFeedback(docId, already ? { type: 'success', message: ALREADY_RESTORED } : { type: 'error', message: 'This could not be restored.' });
      return false;
    }
    showActionFeedback(docId, { type: 'success', message: cut ? RESTORED_PART : 'Restored', action: { label: 'Undo', onClick: () => undoIn(editor) } });
    return true;
  } finally {
    restoring.delete(key);
  }
}

/** A removal broadcast for docId, as this tab hears it. */
export function heardRemoval(docId: string, event: RemovalBroadcast): void {
  const me = myPrincipalId();
  const runs = shownOf(docId);
  if (event.t === 'removal') {
    if (!me || event.by === me || !event.typing.includes(me) || runs.has(event.id)) return;
    const entry: Shown = { message: removalMessage(event.name, event.whole, event.lines), settled: false, kept: false };
    runs.set(event.id, entry);
    showActionFeedback(docId, {
      type: 'success',
      message: entry.message,
      durationMs: REMOVAL_NOTICE_MS,
      action: {
        label: RESTORE_LABEL,
        // At once, even while the run goes on (asking for the event ends it): the pill stays until "Restored" or
        // the error replaces it, so the words never seem to vanish.
        onClick: () => void restoreRemoval(docId, event.id),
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
}
