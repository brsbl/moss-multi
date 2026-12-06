// The one pane hook (A§2.2): CanvasAreaContent calls useMossMultiPane(note) once and reads from it everything a bound
// pane needs: the binding plugin MarkdownEditor mounts in place of its history, the first-sync gate (A§10.3), the
// readiness attributes (A§19), the title and Properties bindings (A§10.4), the top-bar collab slot and the terminal
// reason. A note opened from Trash binds nothing: moss shows it read-only from the owner's one read path for trashed
// notes (A§8), and its restore turns the view into a fresh binding. A note trashed while open stays bound and goes
// terminal in place.
import { LexicalCollaboration } from '@lexical/react/LexicalCollaborationContext';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import type { Provider } from '@lexical/yjs';
import { CollaborationPlugin } from '@moss-multi/lexical-react/LexicalCollaborationPlugin';
import {
  BODY_BINDING_ATTR, BOTTOM_REGION_ATTR, DOC_ID_ATTR, DOC_STATE_ATTR, EDIT_MODE_ATTR, EDITOR_GENERATION_ATTR, EDITOR_PANE_ATTR, SUGGEST_REFUSED_ATTR,
  SUGGEST_SENT_ATTR, SYNC_UNACKED_ATTR, TERMINAL_REASON_ATTR, ROLE_ATTR, type BindingState, type DocState, type EditMode,
} from '@moss-multi/protocol/dom-contract';
import { excludedPropertiesFor } from '@moss-multi/sync/excluded-properties';
import type { BodyUndo } from '@moss-multi/sync/payload-docs';
import { syncNoteEntityAtom } from '@moss/shared/state/atoms';
import { useStore } from 'jotai';
import { $createParagraphNode, $getRoot, $setSelection, SKIP_SCROLL_INTO_VIEW_TAG, type EditorState, type LexicalEditor } from 'lexical';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { Doc, UndoManager } from 'yjs';
import { can, type Role } from '@moss-multi/protocol/roles';
import { knownRole, useDocRole } from '../access.ts';
import { NoteMenuItems, TopBarCollab } from '../slots.tsx';
import { getBridge, WORKSPACE } from '../bridge/index.ts';
import { liftDirOnLargeRemote } from '../dir-lift.ts';
import {
  aliasProvider, docOwner, openDocSession, subscribeDocOwners, VIEW_ONLY, waitDocsAcked, type DocSession, type SessionState,
} from './doc-session.ts';
import { auth } from '../auth.ts';
import { captureCaret, type CaretMark } from './suggest/caret.ts';
import { clearSuggestBusy, dismissUnsaved, modeFor, offerRefused, offerUnsaved, setOpenSuggestions, showMode, subscribeModes, suggestBusy, updateRefused } from './suggest/mode.ts';
import { ReviewMount, SuggestMount } from './suggest/mounts.ts';
import { afterRefusal, NO_SUGGESTION_ROOM } from './suggest/rebuild.ts';
import { readMeta, recordIds, SUGGESTIONS } from '@moss-multi/sync/suggest/records';
import { ReviewBand, SuggestBand } from './suggest/SuggestChrome.tsx';
import { HistoryView, useHistoryOpen } from '../history/HistoryView.tsx';
import { SuggestPlugin, type SuggestPane } from './suggest/SuggestPlugin.tsx';
import { bindFrontmatter } from './frontmatter-binding.ts';
import { bindCommentAtoms } from '../comments/atoms.ts';
import { setAckWaiter } from '../comments/api.ts';
import { setMyPrincipalId } from '../comments/people.ts';
import { markShared } from '../comments/paint.ts';
import { displayTitle, TitleField } from './title-binding.ts';
import { localIdentity, startPresence } from './presence.ts';
import { cursorController } from './cursors.ts';
import { isLanding, subscribeLanding } from './landing.ts';
import { subscribeTerminal, terminalOf, useTerminal } from './terminal.ts';
import { trackUndoFocus } from './undo.ts';
import { keepCaretThroughPeers } from './peer-caret.ts';
import { capturePlace, choosePlace, restorePlace, revealPlace, unsavedBlocks, x958debug, type PendingText, type PlaceMark } from './rebind-place.ts';
import { applyHeld, holdInOrder, type HeldEvent, type HeldKeys, type Release } from './held-keys.ts';
import { guardTextLimit } from './size-guard.ts';
import { x958 } from './x958.ts';
import { NoticeBand, NoticeStack } from './NoticeStack.tsx';
import { showActionFeedback, withdrawActionFeedback } from './feedback.ts';
import { settleRefusal } from '../refusal.ts';
import { RoleBand, watchRefusedTyping } from './RoleBand.tsx';
import { RefusalAnnouncer } from '../surfaces/RefusalAnnouncer.tsx';
import { BOTTOM_REGION, keepCaretInNote, REGION_BOTTOM_PX, REGION_GAP_PX, useToolbarHeight } from './bottom-row.ts';

/**
 * A paste rolled back (T3.B32): the note shows where the pane was when the paste began, not where the paste had
 * scrolled it. Set once the binding has laid out enough of the note to reach it, or after 5 s, whichever is first.
 */
function scrollBack(editor: LexicalEditor, top: number): void {
  const until = Date.now() + 5_000;
  const step = () => {
    const root = editor.getRootElement();
    let scroller: HTMLElement | null = root;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    scroller ??= document.scrollingElement as HTMLElement | null;
    if (!scroller) return;
    if (scroller.scrollHeight - scroller.clientHeight < top && Date.now() < until) {
      requestAnimationFrame(step);
      return;
    }
    // The rebound note restores a caret, which would scroll it into view: the place wins for the next 2 s.
    const target = scroller;
    const pin = () => {
      if (target.scrollTop !== top) target.scrollTop = top;
    };
    pin();
    target.addEventListener('scroll', pin);
    setTimeout(() => target.removeEventListener('scroll', pin), 2_000);
  };
  editor.update(() => $setSelection(null), { tag: SKIP_SCROLL_INTO_VIEW_TAG });
  requestAnimationFrame(step);
}

interface PaneState {
  docState: DocState;
  bodyState: BindingState;
  bodyVisible: boolean;
  resetting: boolean;
  revision: number;
  /** The body holds any text; moss reads its markdown string for this, which a bound note never fills. */
  hasText: boolean;
  /** Edit binds B, Suggest the fork F, Review the composite C (docs/design/suggestions.md §5). */
  mode: EditMode;
  /** Suggest mode's frames sent and refused, published on the pane. */
  suggestSent: number;
  suggestRefused: number;
}

/** +1 for every Lexical editor this tab creates (A§19 `data-editor-generation`, the remount detector). */
let generations = 0;
const generationOf = new WeakMap<LexicalEditor, number>();
function generation(editor: LexicalEditor): number {
  let value = generationOf.get(editor);
  if (value === undefined) {
    value = ++generations;
    generationOf.set(editor, value);
  }
  return value;
}

/** The doc's fields beside its body, bound at first sync (A§10.4): the title and Properties. One per pane. */
class DocFields {
  readonly title: TitleField;
  #frontmatter: { doc: Doc; stop: () => void } | null = null;

  constructor(private readonly store: ReturnType<typeof useStore>) {
    // Every title change names the note everywhere moss shows it: sidebar, breadcrumb, tabs.
    this.title = new TitleField((docId, text) => store.set(syncNoteEntityAtom, { noteId: docId, updates: { title: displayTitle(text) } }));
  }

  bind(docId: string, doc: Doc, canWrite: () => boolean): void {
    this.title.bind(docId, doc);
    if (this.#frontmatter?.doc === doc) return;
    this.#frontmatter?.stop();
    const stop = bindFrontmatter(this.store, docId, doc, canWrite);
    setMyPrincipalId(localIdentity().awarenessData.user?.principalId ?? null);
    setAckWaiter(waitDocsAcked);
    const stopComments = bindCommentAtoms(this.store, docId, doc);
    const updated = () => this.store.set(syncNoteEntityAtom, { noteId: docId, updates: { updatedAt: Math.floor(Date.now() / 1000) } });
    doc.on('update', updated);
    this.#frontmatter = { doc, stop: () => { stop(); stopComments(); doc.off('update', updated); } };
  }

  unbind(doc: Doc | null): void {
    if (!doc) return;
    this.title.unbind(doc);
    if (this.#frontmatter?.doc !== doc) return;
    this.#frontmatter.stop();
    this.#frontmatter = null;
  }
}

/**
 * One pane's binding of one doc: the session the plugin opened, the editor it binds, and the state the pane renders.
 * `data-sync-unacked` is written here, in the tick of the write it reports, not through a render.
 */
/** Steps of a closed record leave the undo stacks (§5): undoing them would rewrite text no suggestion holds now. */
function dropUndo(editor: LexicalEditor | null, clients: number[]): void {
  const stack = editor && (editor as unknown as Record<symbol, BodyUndo | undefined>)[Symbol.for('@lexical/yjs/UndoManager')];
  if (!stack) return;
  const touches = (item: UndoManager['undoStack'][number]) =>
    clients.some((client) => item.insertions.clients.has(client) || item.deletions.clients.has(client));
  // The body's one stack spans the note's manager and each payload's (undo.ts): drop from both levels.
  for (const manager of stack.managers) {
    manager.undoStack = manager.undoStack.filter((item) => !touches(item));
    manager.redoStack = manager.redoStack.filter((item) => !touches(item));
  }
  for (const steps of [stack.undone, stack.redone]) {
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      steps[i].entries = steps[i].entries.filter((entry) => !touches(entry.item));
      if (steps[i].entries.length === 0) steps.splice(i, 1);
    }
  }
}

/** Whether `role` may stay in `mode`: Review for any reader, Edit for any role but a suggester, Suggest from suggester. */
const allows = (mode: EditMode, role: Role | null): boolean =>
  role !== null && (mode === 'review' || (mode === 'edit' ? role !== 'suggester' : can(role, 'suggest')));

/** What a raise can newly let a person do in the note, the most first. */
const RAISED = ['edit', 'suggest', 'comment'] as const;
const RAISED_NOTICE: Record<(typeof RAISED)[number], string> = {
  edit: 'You can now edit this note.',
  suggest: 'You can now suggest changes to this note.',
  comment: 'You can now comment on this note.',
};

/** A refused write's rebind, from the tick the body closes until the person acts and its record is offered (T9.63). */
interface Refused {
  /** Where the caret can go back to in the body, nearest first; null when the keyboard was not in the body's text. */
  marks: PlaceMark[] | null;
  /** The keyboard was in the title, which keeps its own place. */
  title: boolean;
  /** The keyboard was in the body (its text, or a field inside it). */
  inBody: boolean;
  /** What the refused session had written into the note and no ack covered. */
  pending: PendingText[];
  /** Unsaved text of a refusal this one followed before the person acted. */
  carried: string[];
  /** Text written into fields inside the body that no ack covered. */
  fields: string[];
  /** What of `pending` the fresh note does not hold, once it has shown. */
  unsaved: string[] | null;
  hold: HeldKeys | null;
  /** The held keys, in order. */
  events: HeldEvent[];
  /** It stopped a tracked paste, whose rollback keeps the pane's scroll. */
  pasted: boolean;
  /** How the person ended the hold, once they did. */
  released: Release | null;
  /** The card's payload for this record. */
  payload: number | null;
}

class PaneBinding implements SuggestPane {
  #state: PaneState = { docState: 'binding', bodyState: 'unbound', bodyVisible: false, resetting: false, revision: 0, hasText: false, mode: 'edit', suggestSent: 0, suggestRefused: 0 };
  readonly #listeners = new Set<() => void>();
  #session: DocSession | null = null;
  #editor: LexicalEditor | null = null;
  #fields: DocFields | null = null;
  #trashed = false;
  canWrite = true;
  #mode: EditMode;
  #mount: SuggestMount | ReviewMount | null = null;
  /** The mounted doc (F or C) is filled; Edit mode's B is ready at first sync. */
  #mountReady = true;
  /** Suggest input closed by a refusal until F is rebuilt. */
  #inputClosed = false;
  /** The DocDO refused for want of room for suggestions (T5.S4): Suggest input stays closed until the mode changes. */
  #noRoom = false;
  #reviewFallback = false;
  /** A remount is waiting for acks or underway: a mode switch, a rebuilt F or C. */
  #switching = false;
  #target: EditMode;
  #caret: CaretMark | null = null;
  #refused: Refused | null = null;
  /** The caret's way back into the fresh binding, until the editor holds it and its root is editable. */
  #place: { mark: PlaceMark | null; scroll: boolean; tries: number; focus: boolean; refused?: Refused } | null = null;
  #stopOpen: (() => void) | null = null;
  readonly #mountListeners = new Set<() => void>();
  /** A raise waits to bind a fresh session at its role (T9.12), even into the mode the pane already shows. */
  #rebind = false;
  /** What the feedback pill announces once the raised pane can do it; dropped if the role falls below it first. */
  #announce: (typeof RAISED)[number] | null = null;

  #role: Role | null;
  /** `fromTrash`: the editor holds the Trash view's REST content, which is cleared before the plugin binds. */
  constructor(readonly docId: string, fromTrash = false) {
    this.#role = knownRole(docId);
    this.#mode = modeFor(docId, this.#role);
    this.#target = this.#mode;
    this.#state = { ...this.#state, mode: this.#mode };
    if (fromTrash) this.#state = { ...this.#state, resetting: true };
  }

  /** Follows mode requests for this doc while the pane shows it; returns the release. */
  watchModes(): () => void {
    const stop = subscribeModes(() => this.#retarget());
    this.#retarget();
    return () => {
      stop();
      this.#stopOpen?.();
      this.#stopOpen = null;
      showMode(this.docId, null);
    };
  }

  /** Reports the note's open suggestions once synced, so Review is offered, and left, as they come and go (T9.1). */
  #watchOpen(session: DocSession): void {
    this.#stopOpen?.();
    const map = session.doc.getMap(SUGGESTIONS);
    const report = () => {
      if (this.#session !== session || !session.state.synced || session.state.resync) return;
      const open = recordIds(session.doc).filter((id) => {
        const meta = readMeta(session.doc, id);
        return meta?.status === 'open' && !meta.mergedInto;
      });
      setOpenSuggestions(this.docId, open.length);
    };
    map.observeDeep(report);
    const stop = session.subscribe(report);
    queueMicrotask(report);
    this.#stopOpen = () => {
      map.unobserveDeep(report);
      stop();
    };
  }

  setRole(role: Role | null): void {
    const previous = this.#role;
    this.#role = role;
    const gained = previous === null || role === null ? null : RAISED.find((tier) => can(role, tier) && !can(previous, tier)) ?? null;
    if (gained) {
      this.#raised(gained);
      return;
    }
    if (this.#announce && !can(role, this.#announce)) this.#announce = null;
    // A raise's pill still up says what the person can no longer do: it goes now (T9.12).
    if (previous) for (const tier of RAISED) if (can(previous, tier) && !can(role, tier)) withdrawActionFeedback(this.docId, RAISED_NOTICE[tier]);
    this.#retarget(previous !== null);
    if (this.#session) this.#apply(this.#session.state);
  }

  /**
   * A raise in place (T9.12): the pane takes the new role's default mode unless the person chose Review, and a raise
   * to suggest or edit binds a fresh session once every edit is acked, since a socket keeps the role it was admitted
   * at. Moss's feedback pill says what changed once the pane can do it.
   */
  #raised(gained: (typeof RAISED)[number]): void {
    this.#announce = gained;
    // A lowering's notice still up contradicts the raise.
    if (gained !== 'comment') settleRefusal(VIEW_ONLY, 0);
    if (!this.#session && gained !== 'comment') this.canWrite = true;
    if (gained === 'comment' || !this.#session) {
      this.#retarget();
      if (this.#session) this.#apply(this.#session.state);
      return;
    }
    this.#target = modeFor(this.docId, this.#role);
    this.#noRoom = false;
    this.#rebind = true;
    this.#remount();
  }

  get mode(): EditMode {
    return this.#mode;
  }

  get mount(): SuggestMount | ReviewMount | null {
    return this.#mount;
  }

  get body(): Doc | null {
    return this.#session?.doc ?? null;
  }

  get bodyOpen(): boolean {
    return this.#state.bodyState === 'live' || this.#state.bodyState === 'readonly';
  }

  takeCaret(): CaretMark | null {
    // The editor leaving is not the one the caret goes back into.
    if (this.#switching) return null;
    const caret = this.#caret;
    this.#caret = null;
    return caret;
  }

  keepCaret(mark: CaretMark): void {
    this.#caret = mark;
  }

  readonly subscribeMount = (listener: () => void): (() => void) => {
    this.#mountListeners.add(listener);
    return () => this.#mountListeners.delete(listener);
  };

  #mountChanged(): void {
    const suggesting = this.#mount instanceof SuggestMount ? this.#mount : null;
    this.set({ suggestSent: suggesting?.fork.sent ?? 0, suggestRefused: suggesting?.refusals ?? 0 });
    this.#readouts();
    for (const listener of [...this.#mountListeners]) listener();
  }

  /**
   * The suggest readouts, written in the tick `data-sync-unacked` is, so they are current whenever it reads "0"; the
   * render's props give the first value and remove them when the pane leaves Suggest. A pane leaving Suggest keeps
   * its mount until reset, so the mode gates the write.
   */
  #readouts(): void {
    if (this.#mode !== 'suggest') return;
    const pane = this.#editor?.getRootElement()?.closest(`[${EDITOR_PANE_ATTR}]`);
    if (!pane) return;
    const suggesting = this.#mount instanceof SuggestMount ? this.#mount : null;
    pane.setAttribute(SUGGEST_SENT_ATTR, String(suggesting?.fork.sent ?? 0));
    pane.setAttribute(SUGGEST_REFUSED_ATTR, String(suggesting?.refusals ?? 0));
  }

  /**
   * The mode the pane should show changed (a request, or the role): switch once every edit is acknowledged. A role
   * changed in place (a demotion) keeps the mode while the new role allows it, so a demoted editor stays on the body,
   * read-only, and is told why.
   */
  #retarget(roleChanged = false): void {
    if (roleChanged && allows(this.#target, this.#role)) return;
    const target = modeFor(this.docId, this.#role);
    if (target === this.#target) return;
    this.#target = target;
    this.#noRoom = false;
    if (!this.#session && !this.#switching) {
      this.#mode = target;
      this.set({ mode: target });
      return;
    }
    this.#remount();
  }

  /** Remounts the plugin on a fresh doc for the target mode once the DocDO acks every edit (§5 mode switches). */
  #remount(): void {
    if (this.#switching) return;
    this.#switching = true;
    const go = () => {
      // Kept on body text, which every mode's doc holds: never on a pending insert.
      const mount = this.#mount;
      const pending = mount instanceof SuggestMount ? mount.fork.ownClients() : mount instanceof ReviewMount ? new Set(mount.clients.keys()) : new Set<number>();
      if (this.#editor) this.#caret = captureCaret(this.#editor, pending, this.body) ?? this.#caret;
      this.#mode = this.#target;
      this.set({ resetting: true, mode: this.#mode });
    };
    const session = this.#session;
    if (!session || !session.state.unacked) {
      go();
      return;
    }
    const stop = session.subscribe((state) => {
      if (state.unacked) return;
      stop();
      go();
    });
  }

  /**
   * Called from the plugin's provider factory: the doc and provider this mount binds. Edit binds the session's B;
   * Suggest a fork F written as suggestion records; Review the composite C, read-only.
   */
  mountFor(session: DocSession): { doc: Doc; provider: Provider } {
    this.#mount = null;
    // A new mount asks afresh: a busy notice belongs to the one it replaces.
    clearSuggestBusy(this.docId);
    this.#inputClosed = this.#noRoom;
    this.#mountReady = this.#mode === 'edit';
    if (this.#mode === 'edit') return { doc: session.doc, provider: session.provider as unknown as Provider };
    if (this.#mode === 'suggest') {
      const state = auth.get();
      const me = state.status === 'signed-in' ? state.user.id : '';
      const mount: SuggestMount = new SuggestMount(session, me, {
        ready: () => {
          this.#mountReady = true;
          this.#apply(session.state);
          this.#mountChanged();
        },
        refused: (unsaved, reason, limit) => {
          // Input closes in this tick; F is rebuilt once the DocDO has answered everything in flight. A note with no
          // room for more suggestions keeps input closed in the rebuilt F until the mode changes, and a refusal of
          // that F's lease, or of a first lease (F then fills read-only), rebuilds nothing more. Nor does a first lease
          // the person's other Suggest windows leave no room for: the note shows read-only, and Retry asks again.
          const next = afterRefusal(reason, { noRoom: this.#noRoom, ready: this.#mountReady });
          const full = NO_SUGGESTION_ROOM.has(reason);
          this.#noRoom = next.noRoom;
          this.#inputClosed = true;
          this.#editor?.setEditable(false);
          offerUnsaved(this.docId, unsaved, full, limit);
          this.#apply(session.state);
          this.#mountChanged();
          if (next.busy) suggestBusy(this.docId, () => this.#remount());
          if (next.rebuild) this.#remount();
        },
        rebuild: () => this.#remount(),
        closed: (event) => dropUndo(this.#editor, event.clients),
        change: () => this.#mountChanged(),
      });
      mount.editor = this.#editor;
      // A pane letting go with suggestions unanswered leaves the mount delivering them (A§10.1).
      aliasProvider(mount.provider, session, mount.doc, () => mount.retire((unsaved, reason, limit) => offerUnsaved(this.docId, unsaved, NO_SUGGESTION_ROOM.has(reason), limit)));
      this.#mount = mount;
      return { doc: mount.doc, provider: mount.provider as unknown as Provider };
    }
    const mount: ReviewMount = new ReviewMount(session, this.#reviewFallback, {
      remount: (fallback) => {
        this.#reviewFallback = fallback;
        this.#remount();
      },
      change: () => {
        if (!this.#mountReady) {
          this.#mountReady = true;
          this.#apply(session.state);
        }
        this.#mountChanged();
      },
    });
    aliasProvider(mount.provider, session, mount.doc, () => mount.dispose());
    this.#mount = mount;
    return { doc: mount.doc, provider: mount.provider as unknown as Provider };
  }

  trash(trashed: boolean): void {
    this.#trashed = trashed;
    if (trashed && this.#session) this.#session.end('deleted');
  }

  readonly get = (): PaneState => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  set(patch: Partial<PaneState>): void {
    if (Object.entries(patch).every(([key, value]) => this.#state[key as keyof PaneState] === value)) return;
    this.#state = { ...this.#state, ...patch };
    for (const listener of this.#listeners) listener();
  }

  /** Called from the plugin's provider factory with the session it opened. */
  attach(session: DocSession): void {
    this.#session = session;
    if (this.#trashed) session.end('deleted');
    this.set({ docState: 'binding' });
    showMode(this.docId, this.#mode);
    session.subscribe((state) => this.#apply(state));
    this.#apply(session.state);
    this.#mountChanged();
    this.#watchOpen(session);
  }

  /** The gate's editor; the body opens once both it and the first sync are here. */
  bindEditor(editor: LexicalEditor): () => void {
    this.#editor = editor;
    if (this.#session) this.#apply(this.#session.state);
    const stop = subscribeTerminal(() => {
      if (this.#session) this.#apply(this.#session.state);
    });
    const stopLanding = subscribeLanding(() => {
      if (this.#session && this.#editor === editor) this.#apply(this.#session.state);
    });
    return () => {
      stop();
      stopLanding();
      if (this.#editor === editor) {
        this.#letGo();
        this.#editor = null;
      }
    };
  }

  /** The pane's fields; bound now when the doc already synced. Returns the release. */
  attachFields(fields: DocFields): () => void {
    this.#fields = fields;
    const session = this.#session;
    if (session && this.#state.docState === 'live') fields.bind(session.docId, session.doc, () => this.#state.bodyState === 'live' && this.#mode === 'edit');
    return () => {
      if (this.#fields === fields) this.#fields = null;
      fields.unbind(this.#session?.doc ?? null);
    };
  }

  get bodyState(): BindingState {
    return this.#state.bodyState;
  }

  reset(editor: LexicalEditor): void {
    editor.update(() => {
      $getRoot().clear().append($createParagraphNode());
      $setSelection(null);
    }, { discrete: true });
    this.#stopOpen?.();
    this.#stopOpen = null;
    this.#session = null;
    this.#mount = null;
    this.#switching = false;
    // A raise binds its fresh session writable; the server still refuses what the role does not allow.
    if (this.#rebind) {
      this.#rebind = false;
      this.canWrite = true;
    }
    this.set({ resetting: false, revision: this.#state.revision + 1, mode: this.#mode });
    this.#mountChanged();
    // A request made while this switch waited is served next.
    queueMicrotask(() => {
      if (this.#target !== this.#mode) this.#remount();
    });
  }

  /**
   * A refused write is about to close the body (T9.63): the caret's place is kept, every key typed in this pane from
   * now on is held in order until the person acts, and what the session had not saved is remembered. A refusal that
   * follows another before the person acted keeps the first one's place and record.
   */
  #keep(editor: LexicalEditor, session: DocSession): void {
    const carry = this.#refused;
    const root = editor.getRootElement();
    const doc = root?.ownerDocument ?? document;
    const active = doc.activeElement;
    const inBody = !!root && !!active && root.contains(active);
    for (const key of Object.keys(x958debug)) delete x958debug[key];
    x958debug.keep = { inBody, active: active?.tagName ?? null, carry: carry !== null };
    (globalThis as { __x958debug?: unknown }).__x958debug = x958debug;
    this.#place = null;
    if (carry) {
      // A second refusal before the person acted: the same place and the same record, its unsaved text carried.
      carry.carried = [...carry.carried, ...(carry.unsaved ?? unsavedBlocks(carry.pending, null)), ...carry.fields];
      carry.pending = session.pendingText();
      carry.fields = session.pendingFieldText();
      carry.unsaved = null;
      carry.pasted = session.refusedPaste;
      return;
    }
    const marks = inBody ? capturePlace(editor) : null;
    const title = !inBody && (this.#fields?.title.keepPlace() ?? false);
    if (title) this.#fields?.title.deferPlace();
    const refused: Refused = {
      marks, title, inBody, hold: null, pending: session.pendingText(), carried: [], events: [], fields: session.pendingFieldText(),
      unsaved: null, pasted: session.refusedPaste, released: null, payload: null,
    };
    this.#refused = refused;
    if (inBody || title) {
      refused.hold = holdInOrder(doc,
        (element) => (editor.getRootElement()?.contains(element) ?? false) || (this.#fields?.title.owns(element) ?? false),
        (target) => target instanceof Node && ((editor.getRootElement()?.contains(target) ?? false) || (this.#fields?.title.contains(target) ?? false)),
        () => this.#offer(refused),
        (how) => this.#released(editor, refused, how));
      refused.events = refused.hold.events;
    }
    x958debug.held = () => refused.events.map((event) => event.kind === 'text' ? event.text : event.kind);
  }

  /** The record's text as blocks: the unsaved text (all of it until the fresh note has shown), then the held keys typed at its end. */
  #record(refused: Refused): { blocks: string[]; excess: number } {
    const start = [...refused.carried, ...(refused.unsaved ?? unsavedBlocks(refused.pending, null)), ...refused.fields].join('\n');
    const { text, excess } = applyHeld(start, refused.events);
    return { blocks: text ? text.split('\n') : [], excess };
  }

  /** Offers the record back in the card, or keeps the card's copy of it current; the product never types it back. */
  #offer(refused: Refused): void {
    if (this.#refused !== refused && refused.payload === null) return;
    const holding = refused.hold?.on ?? false;
    const { blocks } = this.#record(refused);
    if (refused.payload === null) {
      if (!blocks.length && !holding) return;
      refused.payload = offerRefused(this.docId, blocks, holding);
      return;
    }
    if (!blocks.length && !holding) {
      dismissUnsaved(this.docId, refused.payload);
      return;
    }
    updateRefused(this.docId, refused.payload, blocks, holding);
  }

  /**
   * The person acted. Esc, an arrow key or a press outside the note asks for the caret back where they were: keys are
   * still held until it is placed, so none goes to the page meanwhile. A press in the note, or the focus moving
   * elsewhere, ends the hold, and the keyboard stays where they put it. Nothing held is typed back.
   */
  #released(editor: LexicalEditor, refused: Refused, how: Release): void {
    refused.released = how;
    x958debug.released = how;
    const give = how === 'key' || how === 'pointer-elsewhere';
    if (!give) {
      refused.hold?.stop();
      this.#place = null;
      if (refused.title) this.#fields?.title.release(false);
    } else if (refused.title) {
      this.#fields?.title.whenPlaced(() => {
        refused.hold?.stop();
        this.#offer(refused);
      });
      this.#fields?.title.release(true);
    } else if (refused.unsaved !== null && refused.marks && this.#session) {
      this.#place = { mark: choosePlace(this.#mount?.doc ?? this.#session.doc, refused.marks), scroll: !refused.pasted, tries: 0, focus: true, refused };
      this.placeBack(editor);
    }
    // With no place to go back to (the keyboard was in a field inside the body), the hold goes on until a press.
    this.#offer(refused);
    if (refused.unsaved !== null) this.#refused = null;
  }

  /** The fresh note has shown what it holds, or the note has ended. */
  #back(editor: LexicalEditor, session: DocSession | null, refused: Refused, terminal: boolean, live: boolean): void {
    refused.unsaved = unsavedBlocks(refused.pending, terminal || !session ? null : session.doc);
    if (terminal || !live || !session) {
      refused.hold?.stop();
      this.#fields?.title.release(false);
      this.#offer(refused);
      this.#refused = null;
      return;
    }
    const nothing = !refused.carried.length && !refused.unsaved.length && !refused.fields.length && !refused.events.length;
    x958debug.back = { nothing, released: refused.released, unsaved: refused.unsaved, events: refused.events.length };
    if (refused.released) {
      // The person acted while the note was closed: the caret goes back now if they asked for it.
      const give = refused.released === 'key' || refused.released === 'pointer-elsewhere';
      if (give && refused.marks) {
        this.#place = { refused, mark: choosePlace(this.#mount?.doc ?? session.doc, refused.marks), scroll: !refused.pasted, tries: 0, focus: true };
        queueMicrotask(() => this.placeBack(editor));
      }
      this.#offer(refused);
      this.#refused = null;
      return;
    }
    if (nothing) {
      // Nothing was unsaved and nothing typed meanwhile: the note is what the person saw, and the caret goes straight back.
      refused.hold?.stop();
      refused.released = 'key';
      if (refused.title) this.#fields?.title.release(true);
      else if (refused.marks) {
        this.#place = { mark: choosePlace(this.#mount?.doc ?? session.doc, refused.marks), scroll: !refused.pasted, tries: 0, focus: true };
        queueMicrotask(() => this.placeBack(editor));
      }
      this.#refused = null;
      return;
    }
    // Something is held: the note is shown at the place, the keyboard stays out of it, and the record is offered.
    if (refused.marks) {
      this.#place = { mark: choosePlace(this.#mount?.doc ?? session.doc, refused.marks), scroll: !refused.pasted, tries: 0, focus: false };
      queueMicrotask(() => this.placeBack(editor));
    }
    this.#offer(refused);
  }

  /**
   * Puts the caret back once the root is editable and the editor holds the place (or, while keys are held, only
   * scrolls the note to it): tried at the commit that opens the body and after each editor update.
   */
  placeBack(editor: LexicalEditor): void {
    const place = this.#place;
    if (!place || this.#editor !== editor) return;
    const doc = editor.getRootElement()?.ownerDocument;
    const active = doc?.activeElement ?? null;
    const nowhere = !active || active === doc?.body;
    if (this.#state.bodyState !== 'live' || (place.focus && !nowhere) || (place.tries += 1) > 40) {
      x958debug.gaveUp = { body: this.#state.bodyState, nowhere, tries: place.tries, active: active?.tagName ?? null };
      // A caret that cannot go back leaves the hold on: the person's next press ends it, and no key goes to the page.
      this.#place = null;
      return;
    }
    if (!(place.focus ? restorePlace(editor, place.mark, place.scroll) : revealPlace(editor, place.mark))) return;
    x958debug[place.focus ? 'placed' : 'revealed'] = place.tries;
    this.#place = null;
    // The caret is where the person asked for it: from now on their keys go to the note.
    if (place.refused?.hold?.on) {
      place.refused.hold.stop();
      this.#offer(place.refused);
    }
  }

  /** The pane lets go of its editor: nothing is held any longer, and what was is offered back. */
  #letGo(): void {
    const refused = this.#refused;
    this.#place = null;
    if (!refused) return;
    refused.unsaved ??= unsavedBlocks(refused.pending, null);
    this.#fields?.title.release(false);
    refused.hold?.stop();
    this.#offer(refused);
    this.#refused = null;
  }

  #apply(state: SessionState): void {
    const editor = this.#editor;
    if (!editor) return;
    const terminal = terminalOf(this.docId);
    // Only the session bound now speaks for the next one: a released one's late state never does.
    if (this.#session?.state === state) this.canWrite = state.canWrite;
    // Suggest writes only records, so a suggester's session (which cannot write the body) still types into F.
    // A session admitted below a raise writes nothing until the fresh one binds.
    const writes = !this.#rebind && (this.#mode === 'edit' ? state.canWrite && can(this.#role, 'edit') : this.#mode === 'suggest' && can(this.#role, 'suggest') && !this.#inputClosed);
    const bodyState: BindingState = terminal ? 'terminal' : !state.synced || state.resync || !this.#role || !this.#mountReady ? 'unbound' : writes && !state.writePaused ? 'live' : 'readonly';
    const bound = this.#session !== null && this.#session.state === state;
    // A refused write rebinds a note that stays writable: the person's place is kept before the body closes and blurs.
    if (bound && this.#session && state.resync && this.#session.refused && !terminal && this.#state.bodyState === 'live' && x958('order')) {
      this.#keep(editor, this.#session);
    }
    editor.setEditable(bodyState === 'live');
    closeRoot(editor.getRootElement(), bodyState);
    this.#readouts();
    editor.getRootElement()?.closest(`[${EDITOR_PANE_ATTR}]`)?.setAttribute(SYNC_UNACKED_ATTR, state.unacked || isLanding(editor) ? '1' : '0');
    const session = this.#session;
    if (session && state.synced && !state.resync) this.#fields?.bind(session.docId, session.doc, () => this.#state.bodyState === 'live' && this.#mode === 'edit');
    if (session && state.synced && !state.resync && session.rolledBackScroll !== null) {
      scrollBack(editor, session.rolledBackScroll);
      session.rolledBackScroll = null;
    }
    this.set({
      bodyState,
      bodyVisible: state.synced && !state.resync && this.#mountReady,
      resetting: state.resync || (this.#switching && this.#state.resetting),
      docState: terminal ? 'terminal' : state.retrying ? 'retrying' : !state.synced || state.resync ? 'binding' : state.connection === 'offline' ? 'offline' : 'live',
    });
    const refused = this.#refused;
    if (refused && refused.unsaved === null && (terminal || (bound && state.synced && !state.resync && this.#mountReady))) {
      this.#back(editor, session, refused, terminal !== null, bodyState === 'live');
    }
    const message = this.#announce && RAISED_NOTICE[this.#announce];
    if (message && session && !terminal && !this.#switching && state.synced && !state.resync && this.#mountReady) {
      this.#announce = null;
      queueMicrotask(() => showActionFeedback(this.docId, { type: 'success', message }));
    }
  }
}

/** Lexical gives every checklist item tabindex=-1 on each render; a closed body offers no checkbox (T2.6, R2). */
const CHECK_ITEM = 'li[role="checkbox"]';

function gateCheckItems(root: HTMLElement, live: boolean): void {
  for (const item of root.querySelectorAll(CHECK_ITEM)) {
    if (live) item.setAttribute('tabindex', '-1');
    else item.removeAttribute('tabindex');
  }
}

/** Closed until live: `@lexical/react` gives a non-editable root tabindex=-1, which would let it take focus (R2). */
function closeRoot(root: HTMLElement | null, state: BindingState): void {
  if (!root) return;
  root.setAttribute(BODY_BINDING_ATTR, state);
  gateCheckItems(root, state === 'live');
  if (state === 'live') {
    root.removeAttribute('aria-disabled');
    return;
  }
  const focused = root.ownerDocument.activeElement;
  if (focused instanceof HTMLElement && root.contains(focused)) focused.blur();
  // A body closed for a binding holds no caret: WebKit types at a selection left in an editable root nobody focused.
  if (state === 'unbound') {
    const selection = root.ownerDocument.getSelection();
    if (selection?.anchorNode && root.contains(selection.anchorNode)) selection.removeAllRanges();
  }
  root.removeAttribute('tabindex');
  root.setAttribute('aria-disabled', 'true');
}

const hasText = (state: EditorState): boolean =>
  state.read(() => {
    const root = $getRoot();
    return root.getChildrenSize() > 1 || (root.getFirstChild()?.getTextContentSize() ?? 0) > 0;
  });

/** Inside the composer: binds the editor to the pane and keeps the root's attributes. */
function BindingGate({ binding }: { binding: PaneBinding }): null {
  const [editor] = useLexicalComposerContext();
  const body = usePaneState(binding).bodyState;
  // After the commit that made the root editable, before moss's pending focus runs (a parent's layout effect).
  useLayoutEffect(() => {
    const root = editor.getRootElement();
    if (root) closeRoot(root, body);
    if (body !== 'live') return undefined;
    // The root is editable from this commit on: a caret kept through a refused write goes back now, or with the next frame.
    binding.placeBack(editor);
    const frame = requestAnimationFrame(() => binding.placeBack(editor));
    return () => cancelAnimationFrame(frame);
  }, [binding, body, editor]);
  useLayoutEffect(() => {
    const value = String(generation(editor));
    const stopRoot = editor.registerRootListener((root) => {
      if (!root) return;
      root.setAttribute(EDITOR_GENERATION_ATTR, value);
      closeRoot(root, binding.bodyState);
    });
    const unbind = binding.bindEditor(editor);
    const stopText = editor.registerUpdateListener(({ editorState }) => {
      binding.set({ hasText: hasText(editorState) });
      const root = editor.getRootElement();
      if (root && binding.bodyState !== 'live') gateCheckItems(root, false);
      queueMicrotask(() => binding.placeBack(editor));
    });
    const stopGuard = x958('r10') ? guardTextLimit(editor, () => (binding.mode === 'edit' ? binding.body : null)) : () => undefined;
    return () => {
      stopGuard();
      stopText();
      unbind();
      stopRoot();
      editor.getRootElement()?.closest(`[${EDITOR_PANE_ATTR}]`)?.removeAttribute(SYNC_UNACKED_ATTR);
    };
  }, [binding, editor]);
  return null;
}

/**
 * The vendored V1 plugin with this pane's session, in its own collaboration context (A§10.1: never shared). While
 * another pane of the tab holds the doc, this pane mounts no plugin and stays closed; it binds once the doc is free.
 */
function DocBinding({ docId, binding }: { docId: string; binding: PaneBinding }): ReactNode {
  const [editor] = useLexicalComposerContext();
  // Shared for the binding's whole life, plugin or not: comments never fall back to moss's local path meanwhile.
  useLayoutEffect(() => markShared(editor, docId), [editor, docId]);
  useEffect(() => trackUndoFocus(editor), [editor]);
  const [excluded] = useState(() => excludedPropertiesFor(editor));
  const [identity] = useState(localIdentity);
  const [cursors] = useState(() => cursorController(editor));
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const [overlayReady, setOverlayReady] = useState(false);
  useLayoutEffect(() => editor.registerRootListener(root => {
    overlayRef.current?.remove();
    overlayRef.current = null;
    if (!root?.parentElement) { setOverlayReady(false); return; }
    const overlay = document.createElement('div');
    overlay.dataset.cursorOverlay = '';
    overlay.style.pointerEvents = 'none';
    overlay.style.position = 'absolute';
    overlay.style.inset = '0';
    if (getComputedStyle(root.parentElement).position === 'static') root.parentElement.style.position = 'relative';
    root.parentElement.appendChild(overlay);
    overlayRef.current = overlay;
    setOverlayReady(true);
  }), [editor]);
  useEffect(() => () => { overlayRef.current?.remove(); }, []);
  const { resetting, revision, mode } = usePaneState(binding);
  // A peer's Enter or block change keeps the caret on its words (T9.47); Suggest and Review keep their own caret.
  useEffect(() => (mode === 'edit' ? keepCaretThroughPeers(editor) : undefined), [editor, mode]);
  useEffect(() => {
    if (resetting) binding.reset(editor);
  }, [binding, editor, resetting]);
  const owner = useSyncExternalStore(subscribeDocOwners, () => docOwner(docId));
  const providerFactory = useCallback(
    (id: string, docMap: Map<string, Doc>): Provider => {
      const session = openDocSession(id, binding, binding.canWrite);
      // Refused when another pane took the doc in the same commit: the plugin renders nothing without a provider,
      // and the owner gate above unmounts it until the doc is free.
      if (!session) return undefined as unknown as Provider;
      binding.attach(session);
      const mounted = binding.mountFor(session);
      docMap.set(id, mounted.doc);
      if (!session.stopPresence) {
        const stopPresence = startPresence(id, session.provider);
        const stopCursors = cursors.start(session.provider, id);
        const stopDirLift = liftDirOnLargeRemote(editor, session.doc);
        session.stopPresence = () => { stopPresence(); stopCursors(); stopDirLift(); };
      }
      return mounted.provider;
    },
    [binding, cursors, editor],
  );
  return (
    <LexicalCollaboration>
      {overlayReady && !resetting && (owner === null || owner === binding) ? (
        <CollaborationPlugin
          key={revision}
          id={docId}
          providerFactory={providerFactory}
          shouldBootstrap={false}
          username={identity.name}
          cursorColor={identity.color}
          awarenessData={identity.awarenessData}
          excludedProperties={excluded}
          cursorsContainerRef={overlayRef}
          syncCursorPositionsFn={cursors.sync}
        />
      ) : null}
      <BindingGate binding={binding} />
      <SuggestPlugin pane={binding} />
    </LexicalCollaboration>
  );
}

export interface MossMultiPane {
  /** Every note the web opens is bound to its doc, so moss's REST content paths never run; a note opened from
   * Trash is the one exception, read-only. */
  bound: boolean;
  /** MarkdownEditor's `collaboration` prop; `backgroundWriters` is false outside Edit mode. */
  collaboration: { plugin: ReactNode; backgroundWriters: boolean } | null;
  /** The body is bound, synced and editable; moss's pending body focus waits for it. */
  bodyLive: boolean;
  /** Synced content stays visible when editing pauses or the session ends. */
  bodyVisible: boolean;
  /** The title opens with the body: bound to its doc's Y.Text('title') and synced (A§10.4, R2). */
  titleLive: boolean;
  titleBinding: BindingState;
  /** The title field's binding; CanvasAreaContent's input, paste, drop and emoji paths write through it. */
  title: TitleField;
  hasBodyText: boolean;
  /** The pane root's A§19 attributes. */
  paneProps: Record<string, string>;
  /** Web cues at the start of the top bar's right group, each only while it has something to say (T9.30). */
  topBarCollab: ReactNode;
  /** Web entries in Moss's More actions, before its Trash group (T9.30). */
  noteMenuItems: ReactNode;
  /** The History view, which occupies the pane in place of the editor canvas while it is open (A§14). */
  history: ReactNode;
  noticeBand: ReactNode;
  /** Moss's bottom band where the docked toolbar was: the Trash notice, else a reader's role band (T9.10), else Review's
   * band (T9.1), else the Suggesting row (T9.30). At most one shows: each is for a different role or mode. The
   * pane's notices stand above it, one card leading (T9.41). */
  bottomBand: ReactNode;
  readOnly: boolean;
}

/**
 * Whether the pane shows `docId` as the Trash view. A trashed note is shown that way unless this pane already shows
 * its synced content, which then stays in place, terminal. A restore, from the view or in place, starts a fresh
 * binding: `epoch` counts restores so each one gets its own.
 */
function useTrashView(docId: string | null, trashed: boolean, synced: boolean): { trashView: boolean; restored: boolean; epoch: number } {
  const mode = useRef({ docId, trashed, trashView: trashed, restored: false, epoch: 0 });
  const current = mode.current;
  if (current.docId !== docId) mode.current = { docId, trashed, trashView: trashed, restored: false, epoch: 0 };
  else if (current.trashed && !trashed) mode.current = { docId, trashed, trashView: false, restored: true, epoch: current.epoch + 1 };
  else if (!current.trashed && trashed) mode.current = { ...current, trashed, trashView: current.trashView || !synced };
  return mode.current;
}

export function useMossMultiPane(note: { id: string; trashedAt?: number | null } | null): MossMultiPane {
  const docId = note?.id ?? null;
  const store = useStore();
  const [fields] = useState(() => new DocFields(store));
  const role = useDocRole(docId);
  // The bridge learns of a trash before moss's note record does, so a pane opening that note never binds it.
  const trashed = note?.trashedAt != null || (docId !== null && getBridge()?.[WORKSPACE].isTrashed(docId) === true);
  const synced = useRef<{ docId: string | null; synced: boolean }>({ docId, synced: false });
  if (synced.current.docId !== docId) synced.current = { docId, synced: false };
  const { trashView, restored, epoch } = useTrashView(docId, trashed, synced.current.synced);
  // A fresh binding for every doc the pane shows and every restore of it, none for the Trash view.
  const binding = useMemo(() => (docId && !trashView ? new PaneBinding(docId, restored) : null), [docId, trashView, restored, epoch]);
  useLayoutEffect(() => { binding?.trash(trashed); }, [binding, trashed]);
  useEffect(() => binding?.watchModes(), [binding]);
  useLayoutEffect(() => binding?.setRole(role), [binding, role]);
  useEffect(() => watchRefusedTyping(), []);
  const state = usePaneState(binding);
  if (state.bodyVisible) synced.current.synced = true;
  const terminal = useTerminal(docId);
  const historyOpen = useHistoryOpen(docId);
  const plugin = useMemo(
    () => (docId && binding ? <DocBinding key={`${docId}:${epoch}`} docId={docId} binding={binding} /> : null),
    [binding, docId, epoch],
  );
  // Moss's background writers (A§10.10) run only in Edit: in Suggest they would record their own rewrites (§5).
  const backgroundWriters = state.mode === 'edit';
  const collaboration = useMemo(() => (plugin ? { plugin, backgroundWriters } : null), [plugin, backgroundWriters]);
  const live = state.bodyState === 'live' && !terminal;
  // The title and Properties are the body's own fields: read-only while suggesting or reviewing (§5).
  const titleLive = live && state.mode === 'edit';
  useLayoutEffect(() => fields.title.show(docId), [fields, docId]);
  useLayoutEffect(() => binding?.attachFields(fields), [binding, fields]);
  useLayoutEffect(() => fields.title.setOpen(titleLive), [fields, titleLive]);
  const gone = trashed || terminal === 'deleted';
  // Where the notices stand follows Moss's own record, which draws its Trash notice in the bottom slot: until it does,
  // the pane's card stays there, so a note trashed under its owner always holds one notice (T9.50a).
  const mossNotice = note?.trashedAt != null;
  if (docId && trashView) {
    return {
      bound: false,
      readOnly: true,
      noticeBand: <NoticeBand docId={null} trashed={docId} />,
      bottomBand: null,
      collaboration: null,
      bodyLive: false,
      bodyVisible: true,
      titleLive: false,
      titleBinding: 'readonly',
      title: fields.title,
      hasBodyText: false,
      paneProps: { [EDITOR_PANE_ATTR]: '', [DOC_ID_ATTR]: docId, [DOC_STATE_ATTR]: 'terminal', [TERMINAL_REASON_ATTR]: 'deleted' },
      topBarCollab: null,
      noteMenuItems: null,
      history: null,
    };
  }
  return {
    bound: true,
    readOnly: !live,
    noticeBand: <NoticeBand docId={docId} refusals={docId === null || mossNotice} trashed={docId && mossNotice ? docId : null} />,
    bottomBand: docId ? (
      <BottomRegion docId={docId}>
        {/* Moss shows its Trash notice in this slot instead, so a trashed note's refusals and notices float from the band. */}
        {mossNotice ? null : <><RefusalAnnouncer /><NoticeStack docId={docId} /></>}
        {historyOpen ? null : <><RoleBand docId={docId} /><ReviewBand docId={docId} /><SuggestBand docId={docId} /></>}
      </BottomRegion>
    ) : null,
    collaboration,
    bodyLive: live,
    bodyVisible: state.bodyVisible,
    titleLive,
    titleBinding: terminal ? 'terminal' : titleLive ? 'live' : live ? 'readonly' : state.bodyState,
    title: fields.title,
    hasBodyText: state.hasText,
    paneProps: docId
      ? {
          [EDITOR_PANE_ATTR]: '',
          [DOC_ID_ATTR]: docId,
          ...(role ? { [ROLE_ATTR]: role } : {}),
          [EDIT_MODE_ATTR]: state.mode,
          ...(state.mode === 'suggest' ? { [SUGGEST_SENT_ATTR]: String(state.suggestSent), [SUGGEST_REFUSED_ATTR]: String(state.suggestRefused) } : {}),
          [DOC_STATE_ATTR]: terminal ? 'terminal' : state.docState,
          ...(terminal ? { [TERMINAL_REASON_ATTR]: terminal } : {}),
        }
      : {},
    // A note in Trash has nothing to share, review or count, as in the Trash view (T9.43).
    topBarCollab: docId && !gone ? <TopBarCollab docId={docId} suggestions={binding} /> : null,
    noteMenuItems: docId && !gone ? <NoteMenuItems docId={docId} /> : null,
    history: docId && historyOpen && !terminal ? <HistoryView key={docId} docId={docId} /> : null,
  };
}

/** The pane's one bottom region (T9.30): while Moss's docked toolbar shows, it stands 8 px above it (T9.40). */
/** Where Moss's Trash notice stands above the pane's bottom (CanvasAreaContent, bottom-8). */
const TRASH_NOTICE_BOTTOM_PX = 32;

function BottomRegion({ docId, children }: { docId: string; children: ReactNode }): ReactNode {
  const toolbar = useToolbarHeight(docId);
  // A note gone to Trash says so where Moss's own Trash notice stands, 32 px up (T9.46).
  const trashed = useTerminal(docId) === 'deleted';
  const bottom = toolbar ? REGION_BOTTOM_PX + toolbar + REGION_GAP_PX : trashed ? TRASH_NOTICE_BOTTOM_PX : null;
  return (
    <div {...{ [BOTTOM_REGION_ATTR]: '' }} className={BOTTOM_REGION} style={bottom === null ? undefined : { bottom }} onMouseDown={keepCaretInNote}>
      {children}
    </div>
  );
}

const CLOSED: PaneState = { docState: 'binding', bodyState: 'unbound', bodyVisible: false, resetting: false, revision: 0, hasText: false, mode: 'edit', suggestSent: 0, suggestRefused: 0 };

/**
 * The binding's state as React state rather than a store snapshot: going live must commit in the same render as the
 * editor's own editable flip, so the pending focus finds an editable root; a useSyncExternalStore update would
 * render first, on its own.
 */
function usePaneState(binding: PaneBinding | null): PaneState {
  const [seen, setSeen] = useState(() => ({ binding, state: binding?.get() ?? CLOSED }));
  useEffect(() => {
    if (!binding) return;
    const update = () => setSeen({ binding, state: binding.get() });
    update();
    return binding.subscribe(update);
  }, [binding]);
  return seen.binding === binding ? seen.state : (binding?.get() ?? CLOSED);
}
