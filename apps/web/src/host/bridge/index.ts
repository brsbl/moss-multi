import type { WorkspaceEvent } from '@moss-multi/protocol/workspace';
import { subscribeWorkspace } from '../workspace-channel.ts';
// The web window.electronAPI (A§9), installed whole before moss's App module evaluates: every namespace and
// subscription exists, because moss calls some unconditionally. inventory.ts says how each method is treated;
// a staged method is minimally real until its milestone, and its entry points are hidden through the registry.
import {
  buildCopyNoteLinkClipboardData,
  buildMossNoteLinkClipboardHtml,
} from '@moss-desktop/renderer/editor/utils/note-link-clipboard';
import { displayTitle, liveTitle, writeLiveTitle } from '../collab/title-binding.ts';
import { subscribeTerminal, terminalOf } from '../collab/terminal.ts';
import { askDocAccess, rememberRole, startRoleRead } from '../access.ts';
import { onNativeMenuCommand } from '../media/image-menu.ts';
import { chooseFilesInBrowser, createImagesApi } from '../media/uploads.ts';
import { createWebEmbedPreviewApi } from '../embeds/web-embed-preview.ts';
import { waitForAllAcked } from '../collab/unacked.ts';
import { setWikiCandidates } from '../wiki-links.ts';
import { registerDocOpener } from '../navigation.ts';
import { onNotePopState } from '../note-popstate.ts';
import { anySignal, currentLeave, heldRead, installLeaving, isLeaveCancelled, leaveAwareSend, type Leave } from '../leave.ts';
import type { TrashGuard } from '../trash-guard.ts';
import { SESSION_ENDED_COPY, whenSessionEnded } from '../session-fetch.ts';

/** moss's NoteMetadataRecord: timestamps in seconds, folders as `Notes/...` paths. */
export interface NoteMetadata {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  folderPath: string;
  lastOpenedAt: number | null;
  trashedAt: number | null;
  pinned?: boolean;
  pinnedAt?: number | null;
  /** Backlinks (A§15), on a doc whose backlinks this tab has read. */
  incomingLinks?: NoteLink[];
}

/** moss's NoteLink: one row of LinksSection. */
export interface NoteLink {
  noteId: string;
  title: string;
  folderPath?: string;
  updatedAt?: number;
}

/** moss's NoteSearchResult. */
export interface NoteSearchResult {
  id: string;
  title: string;
  folderPath?: string;
  updatedAt?: number;
  snippet?: string;
  matchType: 'title' | 'content';
}

/** A doc as the API returns it (A§6): timestamps in epoch ms, and the caller's role where the API says it. */
export interface ApiDoc {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  role?: string;
  folderPath?: string;
  surfaced?: boolean;
  /** Shared with the caller directly and listed in the notes panel's Shared section, not the vault's tree (A§11). */
  sharedWithYou?: boolean;
  /** The projected `<slug>.md` (A§5.1); wiki links resolve against its stem (A§15). */
  filename?: string;
  /** The owner's trashed notes only (A§11), in epoch ms. */
  trashedAt?: number | null;
  /** A trashed note of another vault of the caller's own, which is in Trash: that vault's name (T9.43). */
  vaultName?: string;
}

/** Host-only controller, kept outside the ElectronAPI namespace inventory. */
export const WORKSPACE = Symbol('workspace');

export interface Vault { id: string; name: string; role?: string; owned?: boolean }
export interface WorkspaceFolder { id: string; name: string; path: string; surfaced: boolean; createdAt: number; noteCount: number; role?: string; sharedWithYou?: boolean }
/** `GET /api/workspace`: the active vault and its docs. */
export interface WorkspaceListing {
  vault: Vault;
  vaults?: Vault[];
  folders?: WorkspaceFolder[];
  docs: ApiDoc[];
}

type SessionStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** The browser behind the bridge; injected in unit tests. */
export interface BrowserHooks {
  origin: string;
  /** A new tab with no opener. */
  open(url: string): void;
  /** A new tab that keeps this one as its opener; false when the browser blocked it. */
  openWindow(url: string): boolean;
  /** True in a page another site frames, whose session a new tab would not have (auth/frame.ts). */
  framed: boolean;
  /** Loads the print page in a hidden frame of this page, which prints itself once ready (host/pdf-print.ts). */
  printInPlace(url: string): boolean;
  /** Saves `body` through the browser's downloads. */
  download(filename: string, body: Blob): void;
  /** This tab's session storage, and its opener's when an opener of this origin exists. */
  session: SessionStore | null;
  openerSession(): Pick<Storage, 'getItem'> | null;
  /** A new history entry at `path`, the browser's Back returning to this one (T9.19). */
  pushPath(path: string): void;
  replacePath(path: string): void;
  /** The browser's Back or Forward reached a note's address (`/d/<id>`) while moss is mounted. */
  onPopState(listener: () => void): () => void;
  copy(text: string, html: string): Promise<void>;
  /** The file chooser behind "/media → From computer"; `[]` when dismissed. */
  chooseFiles(accept: string): Promise<File[]>;
}

export interface BridgeOptions {
  /** The current path; `/d/$docId` names moss's window-context startup note, `/f/$folderId` the folder to reveal (A§4.2). */
  pathname: () => string;
  /** The share token this tab was opened with (`?share=`), threaded through every read (A§18). */
  share?: () => string | null;
  /** `connecting`: the channel's socket is opening, and its reconcile will read what a note open would. */
  subscribeWorkspace?: (receive: (event: WorkspaceEvent) => void, pause: () => void, connecting: (value: boolean) => void) => () => void;
  fetch?: typeof fetch;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  browser?: BrowserHooks;
  /** Closes docs to writes and waits for their acks before a trash (A§10.6); boot.tsx wires the doc sessions in. */
  trashGuard?: TrashGuard;
  /** Docs a workspace push named, so a session left terminal on a note that is live after all re-asks (A§8). */
  reopenDocs?: (docIds: string[]) => void;
  /** Notes this tab learned are live again (a restore), before moss hears of it: their sessions' `deleted` reason clears. */
  liveAgain?: (docIds: string[]) => void;
  /** The page's current leave (leave.ts); the page's own by default. */
  leaving?: () => Leave | undefined;
  /** Settles once the session ends under this tab, whose session-aware fetch then holds the call it cut off. */
  sessionEnded?: () => Promise<void>;
}

export type { Leave } from '../leave.ts';

type ThemeChoice = 'system' | 'light' | 'dark';
type Listener<T extends unknown[]> = (...args: T) => void;

interface UpdateInput {
  title?: string;
  content?: string;
  pinned?: boolean;
  pinnedAt?: number | null;
  layoutMetadata?: unknown;
  collapsedHeadings?: string[];
  [field: string]: unknown;
}

const ROOT_FOLDER = 'Notes';
/** moss's display name for a note with no title; never authored into the doc (A§5.1 seed). */
const UNTITLED = 'Untitled';
const THEME_KEY = 'moss_theme';
const PINS_KEY = 'moss-multi:pins';
const NOTE_INTELLIGENCE_KEY = 'moss-multi:note-intelligence';
const VAULT_KEY = 'moss-multi:active-vault';
/** Notes whose backlinks this tab keeps current: the ones it opened most recently. */
const BACKLINK_WATCH = 4;
/** A note opened while the workspace socket opens waits this long for its reconcile, then reads its own backlinks. */
export const BACKLINK_AWAIT_MS = 2_000;
const layoutKey = (id: string) => `moss-multi:layout:${id}`;
const collapsedKey = (id: string) => `moss-multi:collapsed-headings:${id}`;
/** The one PDF export session a tab holds: the next Save as PDF replaces it, so session storage never accumulates. */
const PDF_SESSION_KEY = 'moss-multi:pdf-export';
/** Marks the hidden print frame Save as PDF loads in a page another site frames. */
export const PDF_EXPORT_FRAME_ATTR = 'data-pdf-export-frame';
/** How long Save as Markdown waits for unacked edits before refusing. */
export const EXPORT_ACK_WAIT_MS = 8_000;
/** A listing read with no answer, headers or body, by then is given up and asked again. */
export const LISTING_DEADLINE_MS = 15_000;
/** moss reads other notes' content (file-link previews, workspace formulas) at most this many at a time (A§9). */
const CONTENT_READS = 3;

/** moss's save-dialog file name (main/ipc-handlers.ts sanitizeFilename): no path separators or reserved characters. */
export function markdownFileName(title: string): string {
  const name = Array.from(title.normalize('NFKC').trim(), (char) => (char < ' ' || '<>:"/\\|?*'.includes(char) ? '-' : char))
    .join('').replace(/^\.+/, '');
  return `${name || UNTITLED}.md`;
}

type Method<R> = (...args: unknown[]) => Promise<R>;

const seconds = (ms: number) => Math.floor(ms / 1000);
const noop = () => undefined;
/** A subscription that never fires; it must still return an unsubscriber. */
const silent: (callback?: unknown) => () => void = () => noop;
const none: Method<void> = async () => undefined;
const empty: Method<never[]> = async () => [];
const nothing: Method<null> = async () => null;
const refuse = (what: string): Method<never> => async () => {
  throw new Error(`moss-multi: ${what}`);
};
const unavailable = (what: string) => refuse(`${what} is not available on the web`);

/** What moss shows when the server refused a folder change without saying why: always a sentence. */
const FOLDER_REFUSALS: Record<number, string> = {
  401: 'You’re signed out. Sign in again to change folders.',
  403: 'You don’t have permission to change this folder.',
  404: 'That folder is no longer available, or you don’t have access to it.',
  409: 'That change conflicts with the folders as they are now. Refresh and try again.',
};
const FOLDER_UNAVAILABLE = 'The server couldn’t change the folder right now. Try again.';
const FOLDER_GONE = 'That folder is no longer here. It may have been moved or sent to Trash.';
const NOTE_REFUSALS: Record<number, string> = {
  401: 'You’re signed out. Sign in again to change this note.',
  403: 'Only the note’s owner can do that.',
  404: 'That note is no longer available, or you don’t have access to it.',
};
const NOTE_UNAVAILABLE = 'The server couldn’t change the note right now. Try again.';
const UNREACHABLE = 'The server couldn’t be reached. Check your connection and try again.';
/** A trash whose DocDO did not close answers 503; the owner's retry closes it (A§5.1 trash). */
const TRASH_ATTEMPTS = 3;
const TRASH_RETRY_MS = 500;
const openGuard: TrashGuard = { prepare: async () => true, release: () => undefined };

/** The server's own sentence for a refused change, else one chosen by status; moss renders `error.message` as is. */
async function refusalOf(response: Response, fallbacks = FOLDER_REFUSALS, unavailable = FOLDER_UNAVAILABLE): Promise<Error> {
  let message = '';
  try {
    const body = (await response.json()) as { message?: unknown };
    if (typeof body.message === 'string') message = body.message.trim();
  } catch { /* not JSON: fall back below */ }
  return new Error(message || fallbacks[response.status] || unavailable);
}

export function docIdFromPath(pathname: string): string | null {
  const match = /^\/d\/([^/]+)\/?$/.exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}

export function folderIdFromPath(pathname: string): string | null {
  const match = /^\/f\/([^/]+)\/?$/.exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}

export function toNoteMetadata(doc: ApiDoc): NoteMetadata {
  return {
    id: doc.id,
    title: doc.title.trim() ? doc.title : UNTITLED,
    createdAt: seconds(doc.createdAt),
    updatedAt: seconds(doc.updatedAt),
    folderPath: doc.folderPath ?? ROOT_FOLDER,
    lastOpenedAt: null,
    trashedAt: doc.trashedAt != null ? seconds(doc.trashedAt) : null,
  };
}

function readJson<T>(storage: BridgeOptions['storage'], key: string): T | undefined {
  try {
    const raw = storage?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch {
    return undefined;
  }
}

function writeJson(storage: BridgeOptions['storage'], key: string, value: unknown): void {
  if (value === undefined || value === null) storage?.removeItem(key);
  else storage?.setItem(key, JSON.stringify(value));
}

export const inertBrowser: BrowserHooks = {
  origin: 'http://localhost',
  open: noop,
  openWindow: () => false,
  framed: false,
  printInPlace: () => false,
  download: noop,
  session: null,
  openerSession: () => null,
  pushPath: noop,
  replacePath: noop,
  onPopState: () => noop,
  copy: async () => undefined,
  chooseFiles: async () => [],
};

export function createBridge({ pathname, share = () => null, fetch: fetcher = fetch.bind(globalThis), storage = null, browser = inertBrowser, subscribeWorkspace: subscribe, leaving, trashGuard = openGuard, reopenDocs, liveAgain, sessionEnded = () => new Promise<void>(() => undefined) }: BridgeOptions) {
  /** Every API call carries the tab's share token, so a link holder reads and edits through the link (T2.4). */
  const request = (path: string, init: RequestInit = {}) => {
    const token = share();
    return fetcher(path, { credentials: 'same-origin', ...init,
      headers: { accept: 'application/json', ...(token ? { 'x-moss-share': token } : {}), ...init.headers } });
  };
  const follow = leaving ?? currentLeave;
  /** A read (its body included, through `read`) held while the page leaves and sent again if it stays (leave.ts). */
  const heldRequest = <T>(path: string, read: (response: Response) => Promise<T>, init: RequestInit = {}, timeoutMs?: number): Promise<T> =>
    heldRead((signal) => request(path, signal ? { ...init, signal } : init), read, { leaving: follow, timeoutMs });
  /** A change sent at most once; one a leave cut off re-reads the listing once the page stays, then rejects. */
  const sendOnce = async <T>(path: string, init: RequestInit, read: (response: Response) => Promise<T>): Promise<T> => {
    try {
      return await leaveAwareSend((signal) => request(path, signal ? { ...init, signal } : init), read, { leaving: follow });
    } catch (error) {
      if (isLeaveCancelled(error)) await load(workspaceSnapshot?.vault.id ?? storedVault()).catch(() => undefined);
      throw error;
    }
  };
  const listingRequest = (path: string): Promise<WorkspaceListing> => heldRequest(path, async (response) => {
    if (!response.ok) throw new Error(`GET /api/workspace: ${response.status}`);
    return (await response.json()) as WorkspaceListing;
  }, {}, LISTING_DEADLINE_MS);
  let contentReads = 0;
  const contentQueue: (() => void)[] = [];
  /** Runs `work` once fewer than CONTENT_READS are running; a finished read hands its slot to the next. */
  const limited = async <T>(work: () => Promise<T>): Promise<T> => {
    if (contentReads >= CONTENT_READS) await new Promise<void>((resolve) => contentQueue.push(resolve));
    else contentReads += 1;
    try {
      return await work();
    } finally {
      const next = contentQueue.shift();
      if (next) next();
      else contentReads -= 1;
    }
  };
  /** A path in this tab keeps its share token, so a reload or a reconnect still presents it. */
  const withShare = (path: string) => {
    const token = share();
    return token ? `${path}?share=${encodeURIComponent(token)}` : path;
  };
  // The address's history (T9.19): the notes the panes show, the focused note with the panes then, the last live note
  // focused (the one a trashed note's view leaves in the address), and the note the browser's Back or Forward last chose.
  let shownNotes: string[] = [];
  let focused: { id: string | null; panes: string[] } | null = null;
  let lastLive: string | null = null;
  let popped: string | null = null;
  /** Counts in-place opens and Back or Forward, so only the newest pending open switches. */
  let opening = 0;
  const live = (noteId: string) => known.get(noteId)?.trashedAt == null;
  /**
   * The address names the last live note focused again, when the address names another; once that note left the panes
   * (a split pane went on to a trashed note), it names a live note still showing instead (T9.46).
   */
  const addressFocused = () => {
    const showing = lastLive !== null && shownNotes.length > 0 && !shownNotes.includes(lastLive) ? shownNotes.find(live) : undefined;
    const id = showing ?? lastLive;
    if (id && live(id) && docIdFromPath(pathname()) !== id) browser.replacePath(withShare(`/d/${encodeURIComponent(id)}`));
  };

  // Every doc this tab has seen, from the listing or from a create; the listing promise is the boot read.
  let vaultNames: { of: ApiDoc[] | null; names: Map<string, string> } = { of: null, names: new Map() };
  const known = new Map<string, NoteMetadata>();
  /** Writes notes into `known`; the ones it turns from trashed to live are told to the doc sessions first (T9.91). */
  const rememberNotes = (notes: NoteMetadata[]) => {
    const revived = notes.filter((note) => note.trashedAt == null && known.get(note.id)?.trashedAt != null).map((note) => note.id);
    for (const note of notes) known.set(note.id, note);
    if (revived.length) liveAgain?.(revived);
  };
  let listing: Promise<NoteMetadata[]> | null = null;
  let workspaceSnapshot: WorkspaceListing | null = null;
  const workspaceListeners = new Set<() => void>();
  const diskListeners = new Set<Listener<[string[], string[]]>>();
  let loadVersion = 0;
  let stopWorkspace: (() => void) | null = null;
  let channelGeneration = 0;
  let refreshing = false;
  let refreshRetry: ReturnType<typeof setTimeout> | null = null;
  const pauseWorkspace = () => {
    readAwaiting();
    channelGeneration += 1;
    pendingIds.clear();
    touchOnly.clear();
    refreshAll = false;
    if (refreshRetry) clearTimeout(refreshRetry);
    refreshRetry = null;
  };
  let refreshAll = false;
  const pendingIds = new Set<string>();
  /** Pending docs whose pushes said only their updated time changed. */
  const touchOnly = new Set<string>();
  /** Docs a push named, offered to `reopenDocs` once a refresh has read them. */
  const reopenIds = new Set<string>();
  const load = (vaultId: string | null, docId: string | null = null, folderId: string | null = null): Promise<NoteMetadata[]> => {
    const version = ++loadVersion;
    const query = new URLSearchParams();
    if (vaultId) query.set('vault', vaultId);
    if (docId) query.set('doc', docId);
    if (folderId) query.set('folder', folderId);
    // A role is the listing's as of when it was asked: a newer read or access change wins (T9.12).
    const remember = startRoleRead();
    const pending: Promise<NoteMetadata[]> = listingRequest(`/api/workspace${query.size ? `?${query}` : ''}`).then((data) => {
      if (version !== loadVersion) return listing ?? [];
      const vaultsChanged = JSON.stringify([workspaceSnapshot?.vault, workspaceSnapshot?.vaults]) !== JSON.stringify([data.vault, data.vaults]);
      workspaceSnapshot = data;
      try { storage?.setItem(VAULT_KEY, data.vault.id); } catch { /* An in-memory choice still works. */ }
      for (const row of data.docs) remember(row.id, row.role);
      const docs = data.docs.map(toNoteMetadata);
      rememberNotes(docs);
      if (vaultsChanged) workspaceListeners.forEach((listener) => listener());
      return docs;
    });
    listing = pending;
    void pending.catch(() => { if (listing === pending) listing = null; });
    return pending;
  };
  const storedVault = () => {
    try { return storage?.getItem(VAULT_KEY) ?? null; } catch { return null; }
  };
  const refreshForNavigation = async (id: string) => {
    await load(workspaceSnapshot?.vault.id ?? storedVault(), id);
    diskListeners.forEach((listener) => listener([], []));
  };
  const refreshWorkspace = async () => {
    if (refreshing || !workspaceSnapshot) return;
    if (refreshRetry) clearTimeout(refreshRetry);
    refreshRetry = null;
    refreshing = true;
    const generation = channelGeneration;
    try {
      while (generation === channelGeneration && (refreshAll || pendingIds.size)) {
        const ids = [...pendingIds];
        const linked = ids.filter((id) => !touchOnly.has(id));
        const pushed = [...reopenIds];
        const full = refreshAll;
        const since = invalidatedAt;
        pendingIds.clear();
        touchOnly.clear();
        refreshAll = false;
        const version = loadVersion;
        const vault = workspaceSnapshot.vault.id;
        const query = new URLSearchParams({ vault });
        if (!full) for (const id of ids) query.append('ids', id);
        const remember = startRoleRead();
        const data = await listingRequest(`/api/workspace?${query}`);
        if (generation !== channelGeneration) break;
        if (version !== loadVersion) {
          await listing?.catch(() => undefined);
          if (generation !== channelGeneration) break;
          refreshAll = true;
          continue;
        }
        const changedVaults = JSON.stringify([workspaceSnapshot.vault, workspaceSnapshot.vaults]) !== JSON.stringify([data.vault, data.vaults]);
        const removed: Set<string> = new Set(full ? workspaceSnapshot.docs.map((doc) => doc.id) : ids);
        const named = (list: ApiDoc[]) => new Map(list.filter((doc) => removed.has(doc.id)).map((doc) => [doc.id, `${doc.title}\u0000${doc.filename ?? ''}`]));
        const namedBefore = named(workspaceSnapshot.docs);
        const docs: ApiDoc[] = [...(full ? [] : workspaceSnapshot.docs.filter((doc) => !removed.has(doc.id))), ...data.docs]
          .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
        workspaceSnapshot = { ...data, docs };
        const wasTrashed = new Set(pushed.filter((id) => known.get(id)?.trashedAt != null));
        const readIds = new Set(data.docs.map((doc) => doc.id));
        for (const id of removed) if (!readIds.has(id)) known.delete(id);
        for (const doc of data.docs) remember(doc.id, doc.role);
        rememberNotes(data.docs.map(toNoteMetadata));
        listing = Promise.resolve(docs.map(toNoteMetadata));
        if (changedVaults) workspaceListeners.forEach((listener) => listener());
        diskListeners.forEach((listener) => listener(full ? [] : ids, []));
        const namedAfter = named(data.docs);
        rereadBacklinks(full ? null : linked, (id) => namedBefore.get(id) !== namedAfter.get(id), since);
        // A pane terminal on a note that is live after all re-asks (A§8). A note this tab saw in Trash is left to the
        // restore, which remounts its pane with a fresh session.
        for (const id of pushed) reopenIds.delete(id);
        const reopen = pushed.filter((id) => !wasTrashed.has(id) && known.get(id)?.trashedAt == null);
        if (reopen.length) reopenDocs?.(reopen);
      }
    } catch {
      // A note left to this reconcile reads its own backlinks rather than wait on the retry.
      readAwaiting();
      if (generation === channelGeneration) {
        refreshAll = true;
        // Through the listing prerequisite, as any other refresh.
        refreshRetry = setTimeout(() => {
          refreshRetry = null;
          requestWorkspaceRefresh();
        }, 1000);
      }
    } finally {
      refreshing = false;
      if (generation !== channelGeneration && (refreshAll || pendingIds.size)) void refreshWorkspace();
    }
  };
  const requestWorkspaceRefresh = () => {
    const generation = channelGeneration;
    void (listing ?? notes()).then(() => {
      if (generation === channelGeneration) return refreshWorkspace();
    }).catch(() => {
      readAwaiting();
      if (generation !== channelGeneration || refreshRetry) return;
      refreshRetry = setTimeout(() => {
        refreshRetry = null;
        requestWorkspaceRefresh();
      }, 1000);
    });
  };
  // Backlinks (A§15) for the notes this tab opened most recently, carried on their records as moss's incomingLinks
  // and re-read whenever the workspace channel says a doc changed (a DocDO announces a change to its links).
  const backlinks = new Map<string, NoteLink[]>();
  const watched: string[] = [];
  /** Each watched note's backlinks read in flight; dropping the note aborts it, and a newer read supersedes it. */
  const reading = new Map<string, AbortController>();
  /**
   * Clock for backlinks reads against workspace events: each read and each event takes the next tick. A read started
   * after an event, in flight or answered, already sees that event's change.
   */
  let tick = 0;
  let invalidatedAt = 0;
  const readSince = new Map<string, number>();
  /**
   * Notes opened while the channel's socket opens: its reconcile reads them, or they are read when the socket or the
   * reconcile's listing fails, or after BACKLINK_AWAIT_MS.
   */
  const awaiting = new Set<string>();
  let connecting = false;
  let awaitTimer: ReturnType<typeof setTimeout> | null = null;
  const readAwaiting = () => {
    if (awaitTimer) clearTimeout(awaitTimer);
    awaitTimer = null;
    for (const id of [...awaiting]) {
      awaiting.delete(id);
      if (watched.includes(id)) void readBacklinks(id);
    }
  };
  const channelConnecting = (value: boolean) => {
    connecting = value;
    // An opened socket's reconcile is pending and reads them; a failed or stopped one leaves them to read now.
    if (!value && !refreshAll) readAwaiting();
  };
  /** Notes outside the listing that byId opened by their URL through askDocAccess (B238). */
  const admitted = new Set<string>();
  /** Every note this tab learned from its address and not from a listing; it has no sidebar row unless a listing carries it (T9.56). */
  const offList = new Set<string>();
  const readBacklinks = async (id: string) => {
    const path = `/api/docs/${encodeURIComponent(id)}/backlinks`;
    const cancel = new AbortController();
    awaiting.delete(id);
    reading.get(id)?.abort();
    reading.set(id, cancel);
    readSince.set(id, ++tick);
    try {
      const { status, answer } = await heldRead((signal) => {
        // Checked at each send: a trash or revocation may have landed while the read waited out a leave.
        if (cancel.signal.aborted || !watchable(id)) return Promise.reject(new DOMException('The note is gone.', 'AbortError'));
        const both = signal ? anySignal([signal, cancel.signal]) : { signal: cancel.signal, release: noop };
        return request(path, { signal: both.signal }).finally(both.release);
      }, async (response) => ({
        status: response.status,
        answer: response.ok ? await response.json() as { backlinks?: ApiDoc[] } : null,
      }), { leaving: follow });
      if (reading.get(id) !== cancel) return;
      reading.delete(id);
      if (!answer) {
        readSince.delete(id);
        if (status === 404) {
          admitted.delete(id);
          drop(id);
        }
        return;
      }
      if (!Array.isArray(answer.backlinks)) {
        readSince.delete(id);
        return;
      }
      const links = answer.backlinks.map((row): NoteLink => {
        const live = liveTitle(row.id);
        return { noteId: row.id, title: live === null ? toNoteMetadata(row).title : displayTitle(live),
          folderPath: known.get(row.id)?.folderPath ?? ROOT_FOLDER, updatedAt: seconds(row.updatedAt) };
      });
      if (JSON.stringify(links) === JSON.stringify(backlinks.get(id) ?? [])) {
        if (!backlinks.has(id)) backlinks.set(id, links);
        return;
      }
      backlinks.set(id, links);
      // A metadata-only change: moss re-reads this note's record, which now carries the links.
      diskListeners.forEach((listener) => listener([id], []));
    } catch {
      /* The next workspace event or note switch reads them again. */
      if (reading.get(id) === cancel) {
        reading.delete(id);
        readSince.delete(id);
      }
    }
  };
  const unwatch = (id: string) => {
    awaiting.delete(id);
    const at = watched.indexOf(id);
    if (at !== -1) watched.splice(at, 1);
  };
  /** A note that is gone for this tab: no longer watched, its read in flight aborted and its backlinks forgotten. */
  const drop = (id: string) => {
    unwatch(id);
    reading.get(id)?.abort();
    reading.delete(id);
    readSince.delete(id);
    backlinks.delete(id);
  };
  // A session that ends as deleted or revoked drops its note at once, before any listing says so (B178).
  subscribeTerminal(() => {
    for (const id of new Set([...watched, ...reading.keys()])) {
      const closed = terminalOf(id);
      if (closed === 'deleted' || closed === 'revoked') drop(id);
    }
  });
  /**
   * After the listing caught up with a workspace event for `changed` (null: every doc): a watched note that left it
   * (trashed, unshared) is dropped, and the rest are read again unless the only change was the note's own edit, which
   * changes no note's links to it; its rename does. A read started after the newest event the listing covers (`since`)
   * already sees it, so a first load's reconcile does not read the open's note again.
   */
  const rereadBacklinks = (changed: string[] | null, renamed: (id: string) => boolean, since: number) => {
    for (const id of [...watched]) {
      if (!watchable(id)) unwatch(id);
      else if ((readSince.get(id) ?? 0) > since) continue;
      else if (changed === null || renamed(id) || changed.some((other) => other !== id)) void readBacklinks(id);
    }
  };
  // Live listed notes, and live notes opened by their URL outside the listing: moss records links for them, and a
  // trashed or unshared one would 404. A note whose session closed as deleted or revoked is gone though a listing read
  // before D1 caught up still has it.
  const watchable = (id: string) => {
    const closed = terminalOf(id);
    if (closed === 'deleted' || closed === 'revoked') return false;
    if (admitted.has(id) && known.get(id)?.trashedAt == null) return true;
    return workspaceSnapshot?.docs.some((doc) => doc.id === id && doc.trashedAt == null) ?? false;
  };
  /**
   * Opening or focusing a note reads its backlinks once, and never replaces a read in flight (one open does both);
   * workspace events keep a watched note's current.
   */
  const watchBacklinks = (id: string) => {
    if (!watchable(id)) return;
    const at = watched.indexOf(id);
    if (at !== -1) watched.splice(at, 1);
    watched.unshift(id);
    for (const evicted of watched.splice(BACKLINK_WATCH)) awaiting.delete(evicted);
    if (at !== -1 && (backlinks.has(id) || reading.has(id) || awaiting.has(id))) return;
    if (!connecting) {
      void readBacklinks(id);
      return;
    }
    awaiting.add(id);
    // A handshake that neither opens nor fails does not hold the note's backlinks past the bound.
    awaitTimer ??= setTimeout(readAwaiting, BACKLINK_AWAIT_MS);
  };
  const receiveWorkspace = (event: WorkspaceEvent) => {
    if (event.type !== 'meta' && event.type !== 'vaults') return;
    invalidatedAt = ++tick;
    if (event.type === 'vaults' || event.folderIds.length) refreshAll = true;
    if (event.type === 'meta') {
      for (const id of event.docIds) {
        // A note whose only change is its updated time (a touch) gives no other note new backlinks.
        if (!event.touch) touchOnly.delete(id);
        else if (!pendingIds.has(id)) touchOnly.add(id);
        pendingIds.add(id);
        reopenIds.add(id);
      }
    }
    requestWorkspaceRefresh();
  };
  const pins = () => readJson<Record<string, number>>(storage, PINS_KEY) ?? {};
  const withLocal = (listed: NoteMetadata): NoteMetadata => {
    // A doc this tab binds is named by its live Y.Text title, never by a listing read before a rename (A§9).
    const live = liveTitle(listed.id);
    let note = live === null ? listed : { ...listed, title: displayTitle(live) };
    const links = backlinks.get(note.id);
    if (links) note = { ...note, incomingLinks: links };
    const pinnedAt = pins()[note.id];
    return pinnedAt ? { ...note, pinned: true, pinnedAt } : note;
  };
  /** moss's notes:search: title matches over the listing first, then the index's hits across every doc the caller can discover. */
  const search = async ({ query, limit = 20, excludeNoteId, searchTrashed }: { query: string; limit?: number; excludeNoteId?: string; searchTrashed?: boolean }) => {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    if (searchTrashed) {
      // The Trash view searches only the owner's trashed notes, by title; the index holds live docs.
      return (await notes())
        .filter((note) => note.trashedAt != null && note.title.toLowerCase().includes(needle))
        .slice(0, limit)
        .map((note) => ({ id: note.id, title: note.title, folderPath: note.folderPath, updatedAt: note.updatedAt, matchType: 'title' as const }));
    }
    const listed = (await notes()).filter((note) => note.id !== excludeNoteId && note.trashedAt == null);
    const rank = (title: string) => (title === needle ? 0 : title.startsWith(needle) ? 1 : 2);
    const titled: NoteSearchResult[] = listed
      .filter((note) => note.title.toLowerCase().includes(needle))
      .sort((a, b) => rank(a.title.toLowerCase()) - rank(b.title.toLowerCase()) || b.updatedAt - a.updatedAt)
      .map((note) => ({ id: note.id, title: note.title, folderPath: note.folderPath, updatedAt: note.updatedAt, matchType: 'title' }));
    const { results } = await heldRequest(`/api/search?${new URLSearchParams({ q: query.trim(), limit: String(limit) })}`, async (response) => {
      if (!response.ok) throw new Error(`GET /api/search: ${response.status}`);
      return await response.json() as { results: (ApiDoc & { snippet: string; vaultId?: string })[] };
    });
    const seen = new Set(titled.map((hit) => hit.id));
    // Each result carries its own vault, so where a displayed result opens never depends on a later answer (T9.18).
    const indexed: (NoteSearchResult & { vaultId?: string })[] = results.filter((hit) => hit.id !== excludeNoteId && !seen.has(hit.id)).map((hit) => {
      const listedNote = listed.find((note) => note.id === hit.id);
      const title = listedNote?.title ?? toNoteMetadata(hit).title;
      return { id: hit.id, title, folderPath: listedNote?.folderPath ?? ROOT_FOLDER, updatedAt: listedNote?.updatedAt ?? seconds(hit.updatedAt),
        ...(title.toLowerCase().includes(needle) ? { matchType: 'title' as const } : { snippet: hit.snippet, matchType: 'content' as const }),
        ...(hit.vaultId ? { vaultId: hit.vaultId } : {}) };
    });
    return [...titled, ...indexed].slice(0, limit);
  };
  const notes = () => {
    const first = !workspaceSnapshot;
    return (listing ?? load(workspaceSnapshot?.vault.id ?? storedVault(), first ? docIdFromPath(pathname()) : null, first ? folderIdFromPath(pathname()) : null))
      .then((docs) => docs.map(withLocal));
  };
  const byId = async (id: string): Promise<NoteMetadata | undefined> => {
    if (!known.has(id)) await notes();
    if (!known.has(id)) {
      // A doc shared with the caller that the listing does not carry, opened by its URL.
      const answer = await askDocAccess(id, fetcher);
      if (answer.kind === 'open' && !known.has(id)) {
        known.set(id, toNoteMetadata(answer.doc));
        admitted.add(id);
        offList.add(id);
      }
    }
    const note = known.get(id);
    return note && withLocal(note);
  };
  const record = (note: NoteMetadata) => ({
    ...note,
    stickyTabs: [],
    collapsedHeadings: readJson<string[]>(storage, collapsedKey(note.id)),
  });
  /** A doc that will bind gets no content from REST: the binding fills it (A§9). */
  const bindable = (id: string, note: NoteMetadata) => ({ ...record(note), content: '', layoutMetadata: readJson(storage, layoutKey(id)) });
  /** This window's restores on their way, by note: the POST and marking the note live (T9.91). */
  const restoring = new Map<string, Promise<unknown>>();
  const theme = (): ThemeChoice => {
    const stored = storage?.getItem(THEME_KEY);
    return stored === 'light' || stored === 'dark' ? stored : 'system';
  };
  const docUrl = (id: string) => new URL(withShare(`/d/${encodeURIComponent(id)}`), browser.origin).href;
  /** moss's preview window id: any number for an opened tab, null when the browser blocked it. */
  // The print tab loads the note's media through the share link too (B171). In a frame on another site, a new tab
  // holds none of the frame's session, so its media would not load: the print page is a hidden frame of this page.
  const pdfTab = (sessionId: string): number | null => {
    const query = new URLSearchParams({ pdfExportSessionId: sessionId });
    const token = share();
    if (token) query.set('share', token);
    const url = `/pdf-export?${query}`;
    return (browser.framed ? browser.printInPlace(url) : browser.openWindow(url)) ? 1 : null;
  };

  // Folders (A§9): moss names a folder by its `Notes/...` path; the refreshed id↔path map turns it into a server id.
  const idForPath = (path: string): string | null => {
    if (!workspaceSnapshot) return null;
    if (path === ROOT_FOLDER) return workspaceSnapshot.vault.id;
    return workspaceSnapshot.folders?.find((folder) => folder.path === path)?.id ?? null;
  };
  /** The id for a path, re-reading the listing once if this tab's map is behind; a vanished folder is a sentence. */
  const folderId = async (path: string | undefined): Promise<string> => {
    const target = path || ROOT_FOLDER;
    if (!workspaceSnapshot) await notes();
    let id = idForPath(target);
    if (!id) {
      await load(workspaceSnapshot?.vault.id ?? storedVault());
      id = idForPath(target);
    }
    if (!id) throw new Error(FOLDER_GONE);
    return id;
  };
  /** A request whose network failure is the one unreachable sentence. */
  const send = async (path: string, init: RequestInit): Promise<Response> => {
    try {
      return await request(path, init);
    } catch {
      throw new Error(UNREACHABLE);
    }
  };
  /** A folder change: the request, a sentence on refusal, then the fresh listing that moss reads back. */
  const changeFolders = async (path: string, init: { method: string; json?: unknown }): Promise<unknown> => {
    const response = await send(path, {
      method: init.method,
      ...(init.json === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.json) }),
    });
    if (!response.ok) throw await refusalOf(response);
    const answer: unknown = await response.json().catch(() => ({}));
    await load(workspaceSnapshot?.vault.id ?? storedVault()).catch(() => undefined);
    return answer;
  };
  /** Notes and folders re-read after a folder change, as a disk change does on the desktop. */
  const announceFolders = () => diskListeners.forEach((listener) => listener([], []));
  const folderEntry = (folder: WorkspaceFolder) => ({ name: folder.name, path: folder.path, noteCount: folder.noteCount, createdAt: seconds(folder.createdAt) });
  const entryFor = (id: string, fallback: { name: string; path: string }) => {
    const folder = workspaceSnapshot?.folders?.find((candidate) => candidate.id === id);
    return folder ? folderEntry(folder) : { ...fallback, noteCount: 0, createdAt: seconds(Date.now()) };
  };
  /** The trash DELETE, repeated while a DocDO has not closed (503); a refusal is the server's sentence. */
  const sendTrash = async (path: string, fallbacks: Record<number, string>, unavailable: string): Promise<void> => {
    for (let attempt = 1; ; attempt += 1) {
      const response = await send(path, { method: 'DELETE' });
      if (response.ok) return;
      if (response.status !== 503 || attempt >= TRASH_ATTEMPTS) throw await refusalOf(response, fallbacks, unavailable);
      await new Promise((resolve) => setTimeout(resolve, TRASH_RETRY_MS));
    }
  };
  /** Closes `ids` to writes and waits for their acks, then sends the trash; false when they could not close (A§10.6). */
  const trashGuarded = async (ids: string[], path: string, fallbacks: Record<number, string>, unavailable: string): Promise<boolean> => {
    const ready = await trashGuard.prepare(ids);
    let trashed = false;
    try {
      if (!ready) return false;
      await sendTrash(path, fallbacks, unavailable);
      trashed = true;
    } finally {
      trashGuard.release(ids, trashed);
    }
    return true;
  };
  /** Notes in a folder's subtree that this tab may hold open. */
  const notesUnder = (path: string) => (workspaceSnapshot?.docs ?? [])
    .filter((doc) => doc.trashedAt == null && (doc.folderPath === path || doc.folderPath?.startsWith(`${path}/`)))
    .map((doc) => doc.id);
  const moveNotes = async (noteIds: string[], targetFolderPath: string) => {
    const target = await folderId(targetFolderPath);
    for (const id of noteIds) await changeFolders(`/api/docs/${encodeURIComponent(id)}`, { method: 'PATCH', json: { folderId: target } });
    return noteIds.flatMap((id) => {
      const note = known.get(id);
      return note ? [record(withLocal(note))] : [];
    });
  };

  return {
    [WORKSPACE]: {
      duplicate: async (id: string) => {
        const result = await sendOnce(`/api/docs/${encodeURIComponent(id)}/duplicate`, { method: 'POST' }, async (response) => {
          if (!response.ok) throw new Error(`Duplicate: ${response.status}`);
          return await response.json() as { doc: ApiDoc; role: string };
        });
        rememberRole(result.doc.id, result.role);
        const note = toNoteMetadata(result.doc);
        known.set(note.id, note);
        listing = null;
        return { ...record(note), content: '' };
      },
      getSnapshot: () => workspaceSnapshot,
      /**
       * A note the route's gate opened with the tab's token that the listing does not carry (T9.54): known to this tab
       * from that answer, as `byId` would learn it from a second read of the same route.
       */
      admit: (doc: ApiDoc) => {
        if (known.has(doc.id)) return;
        known.set(doc.id, toNoteMetadata(doc));
        admitted.add(doc.id);
        offList.add(doc.id);
      },
      /**
       * A note this tab opened by its address that the listing read last does not carry (a share link's note, T9.54).
       * Moss draws a sidebar row for every note in its list, and its own open-note path adds each note it opens (T9.56).
       */
      outsideListing: (id: string) => offList.has(id) && !workspaceSnapshot?.docs.some((doc) => doc.id === id),
      subscribe: (listener: () => void) => {
        workspaceListeners.add(listener);
        return () => { workspaceListeners.delete(listener); };
      },
      switchVault: async (id: string) => {
        await load(id);
        diskListeners.forEach((listener) => listener([], []));
      },
      /** The vault a displayed search result opens in, when it is another of the caller's listed vaults (T9.18). */
      resultVault: (result: object): string | null => {
        const { vaultId } = result as { vaultId?: unknown };
        const id = typeof vaultId === 'string' ? vaultId : null;
        return id && id !== workspaceSnapshot?.vault.id && workspaceSnapshot?.vaults?.some((vault) => vault.id === id) ? id : null;
      },
      /** The owner trashed this note, as far as this tab knows. */
      isTrashed: (id: string) => known.get(id)?.trashedAt != null,
      /** The vault in Trash a trashed note restores into, when it is not the vault on screen (T9.43). */
      trashedVaultName: (id: string): string | null => {
        const docs = workspaceSnapshot?.docs ?? [];
        if (vaultNames.of !== docs) vaultNames = { of: docs, names: new Map(docs.flatMap((doc) => (doc.vaultName ? [[doc.id, doc.vaultName]] : []))) };
        return vaultNames.names.get(id) ?? null;
      },
      surfacedShared: (id: string) => workspaceSnapshot?.docs.some((doc) => doc.id === id && doc.surfaced) ?? false,
      surfacedFolder: (path: string) => workspaceSnapshot?.folders?.some((folder) => folder.surfaced &&
        (path === folder.path || path.startsWith(`${folder.path}/`))) ?? false,
      /** A listed doc shared with the caller directly: a row of the Shared section (A§11). */
      sharedWithYou: (id: string) => workspaceSnapshot?.docs.some((doc) => doc.id === id && doc.sharedWithYou === true) ?? false,
      /** A listed folder at exactly this path shared with the caller directly; a folder inside it is not. */
      sharedFolderWithYou: (path: string) => workspaceSnapshot?.folders?.some((folder) => folder.path === path && folder.sharedWithYou === true) ?? false,
      /** The listed folder at a moss path, with the caller's role on it. */
      folderAt: (path: string) => workspaceSnapshot?.folders?.find((folder) => folder.path === path) ?? null,
      /** The listed folder with this id; the active vault itself is `Notes`. */
      folderById: (id: string) => (workspaceSnapshot?.vault.id === id
        ? { id, name: workspaceSnapshot.vault.name, path: ROOT_FOLDER }
        : workspaceSnapshot?.folders?.find((folder) => folder.id === id) ?? null),
      /** The caller's role on a sidebar folder (`Notes` is the active vault), or null for a path the map lacks. */
      folderRole: (path: string): string | null => {
        if (!workspaceSnapshot) return null;
        if (path === ROOT_FOLDER) return workspaceSnapshot.vault.role ?? null;
        return workspaceSnapshot.folders?.find((folder) => folder.path === path)?.role ?? null;
      },
    },
    notes: {
      getAll: () => notes(),
      getMetadataByIds: async (ids: string[]) => (await notes()).filter((note) => ids.includes(note.id)),
      getById: async (id: string) => {
        const note = await byId(id);
        if (note && note.trashedAt == null) watchBacklinks(id);
        if (note?.trashedAt != null) {
          // The owner's Trash view reads a trashed note on its one read path, read-only (A§8).
          const answer = await heldRequest(`/api/trash/${encodeURIComponent(id)}`, async (response) =>
            (response.ok ? (await response.json()) as { markdown: string } : null))
            .then((trashed) => ({ trashed }), (error: unknown) => ({ error }));
          // The answer counts only while the note is still trashed here: this window's restore on its way decides
          // first, and a note live again binds whatever the read gave (T9.91).
          await restoring.get(id)?.catch(() => undefined);
          const now = known.get(id);
          if (now && now.trashedAt == null) {
            watchBacklinks(id);
            return bindable(id, withLocal(now));
          }
          if ('error' in answer) throw answer.error;
          return answer.trashed ? { ...record(note), content: answer.trashed.markdown } : undefined;
        }
        return note ? bindable(id, note) : undefined;
      },
      // The DocDO export (A§12) for moss's reads of other notes; undefined for a note the caller cannot read, and a
      // failed read (a 5xx, the network) rejects, as moss's own read does. A bound pane never asks for it (the
      // bound-pane seam), so it never repaints an editor.
      getContent: (id: string) => limited(() => heldRequest(`/api/docs/${encodeURIComponent(id)}/content`, async (response) => {
        if (response.ok) return { id, content: await response.text(), version: 1 };
        if (response.status === 401 || response.status === 403 || response.status === 404) return undefined;
        throw new Error(`GET /api/docs/:id/content: ${response.status}`);
      }, { headers: { accept: 'text/markdown' } })),
      // moss asks only after its own REST save, which a bound note never runs.
      getFrontmatterSuggestions: async () => ({}),
      getHeadings: async (id: string) => {
        const answer = await heldRequest(`/api/docs/${encodeURIComponent(id)}/headings`, async (response) =>
          (response.ok ? await response.json() as { headings?: { level: 1 | 2 | 3 | 4; text: string }[] } : null));
        return Array.isArray(answer?.headings) ? answer.headings : [];
      },
      create: async (title: string, folderPath: string = ROOT_FOLDER) => {
        // moss creates in the active folder; before the first listing the server picks the caller's Home.
        const target = folderPath !== ROOT_FOLDER || workspaceSnapshot ? await folderId(folderPath) : null;
        // "Untitled" is moss's placeholder name; the doc's title starts empty (A§5.1).
        const body = { ...(title.trim() && title.trim() !== UNTITLED ? { title: title.trim() } : {}),
          ...(target ? { folderId: target } : {}) };
        const created = await sendOnce('/api/docs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }, async (response) => {
          if (!response.ok) throw new Error(`POST /api/docs: ${response.status}`);
          return (await response.json()) as { doc: ApiDoc; role?: string };
        });
        rememberRole(created.doc.id, created.role);
        // The answer names the folder by id: the note is in the folder asked for (or the Home the server picked), so
        // moss's active folder stays there and "+ Note" stays offered (T3.B17).
        const note = toNoteMetadata({ ...created.doc, folderPath: created.doc.folderPath ?? (target ? folderPath : ROOT_FOLDER) });
        known.set(note.id, note);
        listing = null;
        return { ...record(note), content: '' };
      },
      update: async (id: string, input: UpdateInput = {}) => {
        // Content reaches a doc only through its binding or a server merge; the bridge has no path that could
        // wipe one (P:Tech; L§4.6 D-F3).
        if ('content' in input) throw new Error(`moss-multi: a content write through the bridge is refused for ${id}`);
        let note = await byId(id);
        if (!note) return undefined;
        if (typeof input.title === 'string' && !writeLiveTitle(id, input.title)) {
          // A doc no pane of this tab binds: the DocDO writes the title into its Y.Text (A§5.1 renameTitle).
          const answer = await sendOnce(`/api/docs/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: input.title }),
          }, async (response) => {
            if (!response.ok) throw new Error(`PATCH /api/docs/${id}: ${response.status}`);
            return (await response.json()) as { doc: ApiDoc };
          });
          note = toNoteMetadata(answer.doc);
          known.set(id, note);
          listing = null;
        }
        if ('pinned' in input || 'pinnedAt' in input) {
          const next = pins();
          if (input.pinned === false) delete next[id];
          else next[id] = input.pinnedAt ?? seconds(Date.now());
          writeJson(storage, PINS_KEY, Object.keys(next).length > 0 ? next : null);
        }
        if ('layoutMetadata' in input) writeJson(storage, layoutKey(id), input.layoutMetadata);
        if ('collapsedHeadings' in input) writeJson(storage, collapsedKey(id), input.collapsedHeadings);
        return record(withLocal(note));
      },
      // Trash (A§10.6): closed to writes and acked first, then the owner's DELETE; moss marks the note trashed.
      delete: async (id: string) => {
        if (!(await trashGuarded([id], `/api/docs/${encodeURIComponent(id)}`, NOTE_REFUSALS, NOTE_UNAVAILABLE))) return false;
        const note = known.get(id);
        if (note) known.set(id, { ...note, trashedAt: seconds(Date.now()) });
        drop(id);
        await load(workspaceSnapshot?.vault.id ?? storedVault()).catch(() => undefined);
        return true;
      },
      restore: async (id: string) => {
        // Live at once: a listing that lands later, or a refresh that supersedes this one, must not reopen the Trash view.
        const restored = () => {
          const note = known.get(id);
          if (note?.trashedAt != null) rememberNotes([{ ...note, trashedAt: null }]);
          return known.get(id);
        };
        const step = (async () => {
          const response = await send(`/api/docs/${encodeURIComponent(id)}/restore`, { method: 'POST' });
          if (!response.ok) throw await refusalOf(response, NOTE_REFUSALS, NOTE_UNAVAILABLE);
          restored();
          return response;
        })();
        restoring.set(id, step);
        const response = await step.finally(() => {
          if (restoring.get(id) === step) restoring.delete(id);
        });
        // A note whose vault came back with it opens in that vault, as a switch to it would (T9.6).
        const answer = await response.json().catch(() => ({})) as { vaultId?: unknown; vaultRestored?: unknown };
        const current = workspaceSnapshot?.vault.id ?? storedVault();
        const into = typeof answer.vaultId === 'string' && answer.vaultId !== current
          && (answer.vaultRestored === true || workspaceSnapshot?.vaults?.some((vault) => vault.id === answer.vaultId)) ? answer.vaultId : null;
        await load(into ?? current).catch(() => undefined);
        if (into) diskListeners.forEach((listener) => listener([], []));
        const note = restored();
        return note ? record(withLocal(note)) : undefined;
      },
      search,
      getFilesystemPath: async (id: string) => docUrl(id),
      // The notes moss's panes show, reported just before the focused one (App.tsx): see setFocusedNoteId.
      setOpenFileWatchTargets: async (ids: string[]) => {
        shownNotes = [...ids];
      },
      copyLinkToClipboard: async (id: string, input: { noteTitle?: string } = {}) => {
        const note = await byId(id);
        const { payload } = buildCopyNoteLinkClipboardData({ noteId: id, noteTitle: input.noteTitle ?? note?.title ?? '', folderPath: ROOT_FOLDER });
        try {
          await browser.copy(docUrl(id), buildMossNoteLinkClipboardHtml(payload));
          return true;
        } catch {
          return false;
        }
      },
      showInFinder: none,
      // Save as PDF is browser print (R4): the session reaches the /pdf-export tab through session storage, which a tab
      // opened with an opener copies; that tab prints once moss's PdfExportApp is ready (host/pdf-print.ts).
      getPdfExportSession: async (sessionId: string) => {
        for (const store of [browser.session, browser.openerSession()]) {
          const held = readJson<{ id: string; payload: unknown }>(store as BridgeOptions['storage'], PDF_SESSION_KEY);
          if (held?.id === sessionId) return held.payload;
        }
        return null;
      },
      createPdfExportSession: async (noteId: string, input: Record<string, unknown> = {}) => {
        // PdfExportApp renders the serialized state and never reads renderedHtml, the largest field.
        const payload: Record<string, unknown> = { noteId, ...input };
        delete payload.renderedHtml;
        const id = crypto.randomUUID();
        writeJson(browser.session, PDF_SESSION_KEY, { id, payload });
        return id;
      },
      openPdfExportPreview: async (sessionId: string) => pdfTab(sessionId),
      openPdfExportRenderSurface: async (sessionId: string) => pdfTab(sessionId),
      exportPdf: unavailable('Exporting a PDF file'),
      // Save as Markdown downloads the server's export (A§12, one converter): content extensions stay and no comment
      // or layout marker is in it. moss's client-side markdown is not used. The server only has what it acked, so the
      // export waits for this tab's edits to be acked and refuses rather than download a file that misses them (A§10.6).
      exportMarkdown: async (id: string, input: { title?: string; markdown?: string } = {}) => {
        if (!(await waitForAllAcked(EXPORT_ACK_WAIT_MS))) {
          throw new Error('Your latest edits haven’t synced yet, so the export would miss them. Try again once they sync.');
        }
        const response = await request(`/api/docs/${encodeURIComponent(id)}/content`, { headers: { accept: 'text/markdown' } });
        if (!response.ok) throw new Error('The note couldn’t export right now. Try again.');
        browser.download(markdownFileName(input.title ?? ''), new Blob([await response.arrayBuffer()], { type: 'text/markdown' }));
        return { canceled: false };
      },
      onExternalFileOpen: silent,
      onInternalFileOpen: (callback?: Listener<[string]>) => {
        // A note deleted or no longer shared since its notice was written ends here, before moss switches to it (T9.46).
        // A note chosen, or another open or Back started, while the answer is out wins: the late answer switches nothing.
        const open = (id: string): Promise<boolean | 'superseded'> => {
          const mine = ++opening;
          const from = focused?.id ?? null;
          return askDocAccess(id, fetcher).then((answer) => {
            if (answer.kind === 'denied') return false;
            if (mine !== opening || (focused?.id ?? null) !== from) return 'superseded';
            void refreshForNavigation(id);
            callback?.(id);
            return true;
          });
        };
        // The browser's Back or Forward opens the note through moss's own switch, which adds no history entry. The
        // listing is read once moss has switched (setFocusedNoteId), as for any visit: read during the switch, it
        // mounted the pane twice. Until moss reaches the chosen note, the notes its switch passes are not visits, however
        // long it takes; a switch that did not happen (moss's switch-result seam) puts the shown note back in the
        // address. A note trashed since its entry was made opens in moss's Trash view, as moss's own arrow opens it,
        // and the address keeps naming the last live note focused (A§8).
        const offPop = browser.onPopState(() => {
          const id = docIdFromPath(pathname());
          if (!id || !callback) return;
          opening += 1;
          popped = live(id) ? id : null;
          if (!popped) addressFocused();
          const result: unknown = (callback as (noteId: string) => unknown)(id);
          if (!popped || !(result instanceof Promise)) return;
          void result.then((switched: unknown) => {
            if (popped !== id || (switched === true && focused?.id !== id)) return;
            popped = null;
            addressFocused();
          }, () => {
            if (popped !== id) return;
            popped = null;
            addressFocused();
          });
        });
        // The bell's notices open a note through moss's own switch (navigation.ts, A§9).
        const offOpen = callback ? registerDocOpener(open) : noop;
        return () => { offPop(); offOpen(); };
      },
      onDiskChange: (callback?: Listener<[string[], string[]]>) => {
        if (callback) diskListeners.add(callback);
        if (!stopWorkspace && diskListeners.size && subscribe) stopWorkspace = subscribe(receiveWorkspace, pauseWorkspace, channelConnecting);
        return () => {
          if (callback) diskListeners.delete(callback);
          if (!diskListeners.size) {
            stopWorkspace?.();
            stopWorkspace = null;
            pauseWorkspace();
          }
        };
      },
      onMetadataReindexed: silent,
      onRequestFlush: silent,
      flushComplete: none,
    },
    folders: {
      list: async () => {
        await notes();
        return (workspaceSnapshot?.folders ?? []).map((folder) => ({ ...folder, createdAt: seconds(folder.createdAt) }));
      },
      create: async ({ name, parentPath, noteIds = [] }: { name: string; parentPath?: string; noteIds?: string[] }) => {
        const parentId = await folderId(parentPath);
        const answer = await changeFolders('/api/folders', { method: 'POST', json: { parentId, name } }) as { folder?: { id: string; name: string } };
        const created = answer.folder?.name ?? name;
        const entry = entryFor(answer.folder?.id ?? '', { name: created, path: `${parentPath || ROOT_FOLDER}/${created}` });
        if (noteIds.length) await moveNotes(noteIds, entry.path);
        announceFolders();
        return entry;
      },
      rename: async ({ currentPath, newName }: { currentPath: string; newName: string }) => {
        const id = await folderId(currentPath);
        // A rename the ended session cut off lets go of moss's input and dialog with the banner's sentence (T9.17).
        const answer = await Promise.race([
          changeFolders(`/api/folders/${encodeURIComponent(id)}`, { method: 'PATCH', json: { name: newName } }),
          sessionEnded().then(() => { throw new Error(SESSION_ENDED_COPY); }),
        ]) as { folder?: { name: string } };
        announceFolders();
        const renamed = answer.folder?.name ?? newName;
        return entryFor(id, { name: renamed, path: `${currentPath.split('/').slice(0, -1).join('/')}/${renamed}` });
      },
      // moss's one caller trashes the subtree; the server keeps it as one batch for restore (A§6). Its open notes
      // close to writes and ack first, as a note's trash does (A§10.6).
      delete: async ({ path }: { path: string; moveNotesTo?: 'root' | 'trash' }) => {
        const id = await folderId(path);
        if (!(await trashGuarded(notesUnder(path), `/api/folders/${encodeURIComponent(id)}`, FOLDER_REFUSALS, FOLDER_UNAVAILABLE))) return false;
        await load(workspaceSnapshot?.vault.id ?? storedVault()).catch(() => undefined);
        announceFolders();
        return true;
      },
      moveNotes: async ({ noteIds, targetFolderPath }: { noteIds: string[]; targetFolderPath: string }) => {
        const moved = await moveNotes(noteIds, targetFolderPath);
        announceFolders();
        return moved;
      },
      moveFolder: async ({ sourcePath, targetParentPath }: { sourcePath: string; targetParentPath: string }) => {
        const id = await folderId(sourcePath);
        const parentId = await folderId(targetParentPath);
        await changeFolders(`/api/folders/${encodeURIComponent(id)}`, { method: 'PATCH', json: { parentId } });
        announceFolders();
        const name = sourcePath.split('/').pop() ?? '';
        return entryFor(id, { name, path: `${targetParentPath}/${name}` });
      },
      showInFinder: none,
    },
    agent: {
      execute: unavailable('The agent'),
      cancel: none,
      cancelByTabId: none,
      onStream: silent,
    },
    chat: { getMessages: empty },
    checkpoints: { getAll: empty },
    files: { search: empty, listDirectory: empty, open: empty },
    images: {
      ...createImagesApi({ request, chooseFiles: (accept) => browser.chooseFiles(accept) }),
      copyFromPath: unavailable('Copying a local file'),
    },
    // No screenshots: an HTML block's preview is its live sandboxed frame (host/html-frame.ts).
    htmlPreview: { ensure: nothing, onMaterialized: silent, onFailed: silent },
    webEmbedPreview: createWebEmbedPreviewApi(request),
    videoThumbnail: { ensure: nothing, onMaterialized: silent },
    system: {
      showEmojiPanel: none,
      getMediaServerInfo: nothing,
      getGlobalShortcut: async () => ({ quickCapture: '', enabled: false }),
      setGlobalShortcut: async () => false,
      setGlobalShortcutEnabled: none,
      // The image context menu offers Edit Alt Text… on any image in an editable note (deviation 5; ImageContextMenu).
      setImageAltTextMenuEnabled: none,
      // Open in New Window is a browser tab (R4).
      createWindow: async (input: { noteId?: string | null } = {}) => {
        browser.open(input.noteId ? docUrl(input.noteId) : new URL(withShare('/'), browser.origin).href);
        return { action: 'created' as const, windowId: -1 };
      },
      getWindowContext: async () => ({ windowId: 1, initialNoteId: docIdFromPath(pathname()), launchReason: 'initial-launch' as const, openedFromWindowId: null }),
      // The address follows the focused note, so a reload or a copied URL reopens it (A§4.2).
      // A pane going to another note is a visit with its own history entry, so the browser's Back returns to the note
      // before it (T9.19). The first note, a redirect, a trashed note's successor and focus moving between split panes
      // (a note that was already showing, or one still showing) replace the address instead. Moss makes no focus report
      // until its startup selection has picked the tab's first note (seam startup-focus in App.tsx, T9.53), so the
      // first report is that note.
      setFocusedNoteId: async (id: string | null) => {
        const before = focused;
        focused = { id, panes: shownNotes };
        if (id && live(id)) watchBacklinks(id);
        const address = docIdFromPath(pathname());
        // A trashed note has no address: a fresh load of it is the one 404 (A§8). Back or Forward may have reached it.
        if (!id || !live(id)) {
          if (id && popped === id) popped = null;
          // Also when the note the address names has just left the panes.
          if (id && (address === id || (address !== null && shownNotes.length > 0 && !shownNotes.includes(address)))) addressFocused();
          return;
        }
        lastLive = id;
        if (popped === id && address === id) {
          popped = null;
          await refreshForNavigation(id);
          return;
        }
        if (address === id) return;
        // Back or Forward chose a note moss is still switching to; the notes it passes on the way are not visits.
        if (popped && popped === address) return;
        popped = null;
        const visit = before?.id != null && before.id === address && live(before.id)
          && !before.panes.includes(id) && !shownNotes.includes(before.id);
        const path = withShare(`/d/${encodeURIComponent(id)}`);
        if (visit) browser.pushPath(path);
        else browser.replacePath(path);
        await refreshForNavigation(id);
      },
      startWindowDrag: none,
      moveWindowDrag: none,
      endWindowDrag: none,
      onGlobalShortcutActivated: silent,
      onNativeMenuCommand,
      waitForReady: async () => {
        await notes().catch(() => undefined);
      },
    },
    filesystem: {
      openFolderDialog: empty,
      openFileDialog: empty,
      readDirectory: async (path: string) => ({ path, entries: [] }),
      getHomeDirectory: async () => '',
      readFile: unavailable('Reading a local file'),
    },
    grantedDirs: { list: empty, grant: empty, revoke: empty },
    externalNotes: { close: async () => false, closeByRoot: empty, resolveLink: nothing },
    update: { install: none, onReady: silent },
    analytics: {
      capture: async (event: string, properties: Record<string, unknown> = {}) => {
        if (event !== 'feedback_submitted') return;
        const response = await request('/api/feedback', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ body: properties.feedback_text, email: properties.email, page: pathname() }),
        });
        if (!response.ok) throw new Error(`POST /api/feedback: ${response.status}`);
      },
    },
    shell: { revealPath: none },
    settings: {
      getNoteIntelligence: async () => storage?.getItem(NOTE_INTELLIGENCE_KEY) !== 'false',
      setNoteIntelligence: async (enabled: boolean) => storage?.setItem(NOTE_INTELLIGENCE_KEY, String(enabled)),
      getTheme: async () => theme(),
      setTheme: async (choice: ThemeChoice) => storage?.setItem(THEME_KEY, choice),
      isDefaultMdEditor: async () => true,
      setDefaultMdEditor: async () => true,
      getDefaultEditorPromptDismissed: async () => true,
      setDefaultEditorPromptDismissed: none,
    },
    appConfig: {
      getWorkspacePath: async () => ({ path: null, envOverride: false, effectivePath: '' }),
      setWorkspacePath: async () => ({ success: false, error: 'not available on the web' }),
      pickWorkspaceFolder: nothing,
      restartApp: none,
    },
  };
}

export type Bridge = ReturnType<typeof createBridge>;
let installedBridge: Bridge | null = null;
export const getBridge = () => installedBridge;

function localStorageOrNull(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null; // storage disabled: the theme still follows the in-memory atom
  }
}

function sessionStorageOrNull(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function windowBrowser(): BrowserHooks {
  return {
    origin: window.location.origin,
    open: (url) => {
      window.open(url, '_blank', 'noopener');
    },
    openWindow: (url) => window.open(url, '_blank') !== null,
    framed: window.self !== window.top,
    printInPlace: (url) => {
      document.querySelector(`iframe[${PDF_EXPORT_FRAME_ATTR}]`)?.remove();
      const frame = Object.assign(document.createElement('iframe'), { src: url, title: 'Save as PDF', tabIndex: -1 });
      frame.setAttribute(PDF_EXPORT_FRAME_ATTR, '');
      frame.setAttribute('aria-hidden', 'true');
      // Laid out at a page's width inside the viewport, under the app and transparent: a browser throttles an off-screen
      // frame's animation frames, which PdfExportApp waits on. It goes once printing ends.
      frame.style.cssText = 'position:fixed;left:0;top:0;width:1024px;height:768px;border:0;opacity:0;pointer-events:none;z-index:-1;';
      frame.addEventListener('load', () => frame.contentWindow?.addEventListener('afterprint', () => frame.remove(), { once: true }));
      document.body.appendChild(frame);
      return true;
    },
    download: (filename, body) => {
      const href = URL.createObjectURL(body);
      const link = Object.assign(document.createElement('a'), { href, download: filename });
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(href), 60_000);
    },
    session: sessionStorageOrNull(),
    openerSession: () => {
      try {
        const opener = window.opener as Window | null;
        return opener && opener.location.origin === window.location.origin ? opener.sessionStorage : null;
      } catch {
        return null; // an opener on another origin
      }
    },
    // Moss keeps its own back and forward (A§9 navigation), so the address changes without the router: TanStack wraps
    // window.history.replaceState, and the route change it reports would remount moss's whole App.
    replacePath: (path) => History.prototype.replaceState.call(window.history, window.history.state, '', path),
    pushPath: (path) => History.prototype.pushState.call(window.history, window.history.state, '', path),
    // Back or Forward between two notes is moss's to handle; the router never hears it (host/note-popstate.ts).
    onPopState: onNotePopState,
    copy: async (text, html) => {
      if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return navigator.clipboard.writeText(text);
      await navigator.clipboard.write([
        new ClipboardItem({ 'text/plain': new Blob([text], { type: 'text/plain' }), 'text/html': new Blob([html], { type: 'text/html' }) }),
      ]);
    },
    chooseFiles: chooseFilesInBrowser,
  };
}

/** Installs the bridge on `window` before App's module evaluates (A§4.3). */
export function installBridge(
  authStore: import('../auth-state.ts').AuthStore,
  trashGuard?: TrashGuard,
  onWorkspaceEvent?: (event: WorkspaceEvent) => void,
  reopenDocs?: (docIds: string[]) => void,
  liveAgain?: (docIds: string[]) => void,
): Bridge {
  const bridge = createBridge({ pathname: () => window.location.pathname, storage: localStorageOrNull(), browser: windowBrowser(), trashGuard, reopenDocs, liveAgain,
    // A 401 that means the session ended ends the tab in place, and the call never settles (auth-state.ts).
    fetch: authStore.sessionAware(fetch.bind(globalThis)),
    sessionEnded: whenSessionEnded,
    share: () => new URLSearchParams(window.location.search).get('share'),
    leaving: installLeaving(),
    subscribeWorkspace: (receive, pause, connecting) => subscribeWorkspace({
      onPause: pause,
      onConnecting: connecting,
      auth: authStore,
      socket: () => new WebSocket(`${window.location.origin.replace(/^http/, 'ws')}/api/workspace/ws`),
      visible: () => document.visibilityState === 'visible',
      onVisible: (callback) => {
        const visible = () => { if (document.visibilityState === 'visible') callback(); };
        document.addEventListener('visibilitychange', visible);
        window.addEventListener('online', visible);
        return () => { document.removeEventListener('visibilitychange', visible); window.removeEventListener('online', visible); };
      },
    }, (event) => {
      receive(event);
      onWorkspaceEvent?.(event);
    }),
  });
  installedBridge = bridge;
  // A trashed note is no wiki-link target (A§15).
  setWikiCandidates(() => (bridge[WORKSPACE].getSnapshot()?.docs ?? []).filter((doc) => doc.trashedAt == null));
  (window as unknown as { electronAPI: Bridge }).electronAPI = bridge;
  return bridge;
}
