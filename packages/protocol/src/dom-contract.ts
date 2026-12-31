// The DOM contract (A§19): names the product publishes and e2e/lib and the QA prelude read.

/** `<meta name="moss-build" content="<commit>:<bundleHash>">`, rendered by the Worker's SSR. */
export const BUILD_META = 'moss-build';

/** `html[data-client-build="<commit>:<clientHash>"]`, stamped by the client entry before React mounts. */
export const CLIENT_BUILD_ATTR = 'data-client-build';

/**
 * On `html`: `booting` in the SSR document; `ready` once moss's shell renders, or once /login's card accepts input;
 * `degraded` while the session lookup keeps failing, retrying in place (R10).
 */
export const APP_STATE_ATTR = 'data-app-state';
export const APP_STATES = ['booting', 'ready', 'degraded'] as const;
export type AppState = (typeof APP_STATES)[number];

/** Each editor pane root carries both. */
export const EDITOR_PANE_ATTR = 'data-editor-pane';
export const DOC_ID_ATTR = 'data-doc-id';

/** On the pane root. `live` only after first sync and an editable root, set in one effect. */
export const DOC_STATE_ATTR = 'data-doc-state';
export const DOC_STATES = ['binding', 'retrying', 'live', 'offline', 'terminal'] as const;
export type DocState = (typeof DOC_STATES)[number];

/** On the title field and the body root. While not `live`, the element is non-focusable. */
export const TITLE_BINDING_ATTR = 'data-title-binding';
export const BODY_BINDING_ATTR = 'data-body-binding';
export const BINDING_STATES = ['unbound', 'live', 'readonly', 'terminal'] as const;
export type BindingState = (typeof BINDING_STATES)[number];

/** On the body root: +1 on every Lexical editor creation (remount detector). */
export const EDITOR_GENERATION_ATTR = 'data-editor-generation';

/** On the pane: `0` or `1`. */
export const SYNC_UNACKED_ATTR = 'data-sync-unacked';

/** On the pane: `sheet` while the note is a Sheet (frontmatter `page: sheet`); absent otherwise. */
export const PAGE_ATTR = 'data-page';
/** On a Sheet's table, and on each of its cells below the column titles, that column's title. */
export const SHEET_TABLE_ATTR = 'data-sheet-table';
export const SHEET_TITLE_ATTR = 'data-sheet-title';
/** Paint on a Sheet's rows and cells for sheet.css, which has no `:has()`: WebKit re-checks such a rule on every insert
 *  in any note, and a 10,000-line paste held the tab for seconds. A row with a column title; a row's cell count, up to 12;
 *  a cell holding only its empty line; and a cell's empty line just above a picture. */
export const SHEET_HEADER_ROW_ATTR = 'data-sheet-header';
export const SHEET_COLUMNS_ATTR = 'data-sheet-columns';
export const SHEET_EMPTY_ATTR = 'data-sheet-empty';
export const SHEET_GAP_ATTR = 'data-sheet-gap';
/** On an open cell a photo on its way will take: its loading shape, on this screen only (sheet/fill.ts). */
export const SHEET_COMING_ATTR = 'data-sheet-coming';
/** The card offering the photos a page that went away left uploading, kept on the device (sheet/KeptPhotosCard.tsx). */
export const KEPT_PHOTOS_ATTR = 'data-kept-photos';

/** On the connection indicator, in the pane's top bar. */
export const CONNECTION_ATTR = 'data-connection';
/**
 * Also on it: `kept` while this note's unacked edits are kept on the device (they outlive the tab), `window` while
 * only this window holds them (no storage, it failed, or a frame on another site whose storage may not last).
 */
export const UNSENT_DEVICE_ATTR = 'data-unsent-device';
export const CONNECTION_STATES = ['online', 'reconnecting', 'offline'] as const;
export type ConnectionState = (typeof CONNECTION_STATES)[number];

/** On the pane. */
export const TERMINAL_REASON_ATTR = 'data-terminal-reason';
/** `suggest-cooldown`: the 60 s suggestion cooldown (a 4429 naming it), which reconnects by itself once it ends. */
export const TERMINAL_REASONS = ['deleted', 'revoked', 'session-ended', 'unavailable', 'conn-limit', 'outdated', 'suggest-cooldown'] as const;
export type TerminalReason = (typeof TERMINAL_REASONS)[number];

/** The reserved notice band under each pane's top bar (A§10.5): in flow and zero-height; input refusals show in it. */
export const NOTICE_BAND_ATTR = 'data-notice-band';
/** The pane's one bottom region (T9.30): its mode or capability row nearest the bottom, its notices just above (T9.41). */
export const BOTTOM_REGION_ATTR = 'data-bottom-region';

/**
 * The connection notice, floating in the pane's bottom region (T9.40): `retrying` while a first sync is late, `offline` while a synced doc is not
 * delivering, `halted` after a refused write stopped the doc, `suggest-busy` while the person's other Suggest windows
 * hold every lease this one asked for, or the terminal reason.
 */
export const CONNECTION_BANNER_ATTR = 'data-connection-banner';
export const CONNECTION_BANNERS = ['retrying', 'offline', 'halted', 'suggest-busy', ...TERMINAL_REASONS] as const;
export type ConnectionBanner = (typeof CONNECTION_BANNERS)[number];

/**
 * The quiet pending-write cue in the pane's bottom region (T9.40): `pending` once a write has waited 2 s for its ack,
 * `settled` for the 1 s after the last ack, with no words. Absent otherwise.
 */
export const CONNECTION_CUE_ATTR = 'data-connection-cue';
export const CONNECTION_CUES = ['pending', 'settled'] as const;
export type ConnectionCue = (typeof CONNECTION_CUES)[number];

/** On the pane: the effective role. */
export const ROLE_ATTR = 'data-role';

/** Presence: the pile in the top bar holds one chip per other client (zero when alone). */
export const PRESENCE_PILE_ATTR = 'data-presence-pile';
export const PRESENCE_CHIP_ATTR = 'data-presence-chip';
export const CLIENT_ID_ATTR = 'data-client-id';
export const PRINCIPAL_ID_ATTR = 'data-principal-id';
export const PRESENCE_COLOR_ATTR = 'data-presence-color';
export const SELF_ATTR = 'data-self';

/** Remote cursor overlay parts, each with `data-principal-id`. */
export const REMOTE_CARET_ATTR = 'data-remote-caret';
export const REMOTE_SELECTION_ATTR = 'data-remote-selection';
export const REMOTE_LABEL_ATTR = 'data-remote-label';

/** Every web-added control; it must sit inside `[data-top-bar]` or the notes-panel header. */
export const COLLAB_CHROME_ATTR = 'data-collab-chrome';
export const TOP_BAR_ATTR = 'data-top-bar';

/** The scrollable editor region: the floating-chrome detector's target. */
export const EDITOR_CANVAS_ATTR = 'data-editor-canvas';

/** DS menus, dialogs, popovers, sheets and the phone notes overlay: the floating detector's allowlist. */
export const OVERLAY_SURFACE_ATTR = 'data-overlay-surface';

/**
 * A block header's Add comment control (code, chart, canvas, media). The one control a `readonly` body may hold, so a
 * commenter can comment on blocks.
 */
export const COMMENT_ENTRY_ATTR = 'data-comment-entry';

/**
 * Text a person typed in a comment thread that the thread could not keep, offered back to them until they dismiss it:
 * `reply` or `edit`. A press inside it is not a click away from the open thread.
 */
export const COMMENT_HELD_ATTR = 'data-comment-held';

/** The notice stack's container: a press anywhere inside it is not a click away from an open comment thread either. */
export const KEEPS_THREAD_ATTR = 'data-keeps-thread';

/** moss's own floating selection toolbar. */
export const FLOATING_TOOLBAR_ATTR = 'data-floating-selection-toolbar';

/** The single refusal announcer, a visible live region. */
export const INPUT_REFUSAL_ATTR = 'data-input-refusal';

/** Notes-list rows, with `data-doc-id` and `data-active`. */
export const SIDEBAR_ROW_ATTR = 'data-sidebar-row';
export const ACTIVE_ATTR = 'data-active';

/** A section of the notes list; `shared` holds what was shared with the caller directly (A§11, T9.97). */
export const SIDEBAR_SECTION_ATTR = 'data-sidebar-section';

/** Trash-view rows, with `data-doc-id` (T2.3). */
export const TRASH_ROW_ATTR = 'data-trash-row';

/** The retention notice on a note open in the Trash view; its words come from protocol/retention.ts. */
export const RETENTION_NOTICE_ATTR = 'data-retention-notice';

/** Suggest mode (docs/design/suggestions.md §5, §8): the pane's mode, the role-locked chip, the toolbar toggle, the
 * band offering back text a closed suggestion could not keep, and painted suggestion markers. */
export const EDIT_MODE_ATTR = 'data-edit-mode';
export const EDIT_MODES = ['edit', 'suggest', 'review'] as const;
export type EditMode = (typeof EDIT_MODES)[number];
export const SUGGEST_CHIP_ATTR = 'data-suggest-chip';
export const SUGGEST_TOGGLE_ATTR = 'data-suggest-toggle';
/** The card offering back unsaved text: a closed suggestion's, and a comment thread's (COMMENT_HELD_ATTR) beside it. */
export const SUGGEST_UNSAVED_ATTR = 'data-suggest-unsaved';
/** In that card: text kept on the device that could not be sent, valued with its reason (protocol/unsent.ts). */
export const UNSENT_HANDBACK_ATTR = 'data-unsent-handback';
export const SUGGEST_MARK_ATTR = 'data-suggest-mark';
/** The band at the canvas's bottom while someone who can edit or suggest is in Review. */
export const REVIEW_BAND_ATTR = 'data-review-band';
/** The band at the canvas's bottom that tells a viewer or commenter they cannot edit the note. */
export const ROLE_BAND_ATTR = 'data-role-band';
/** The pane's bottom mode row while it suggests (T9.30): "Suggesting", and Stop suggesting for an editor. */
export const MODE_ROW_ATTR = 'data-mode-row';
/** On the pane: suggest frames sent and refused by this pane's fork (test readouts). */
export const SUGGEST_SENT_ATTR = 'data-suggest-sent';
export const SUGGEST_REFUSED_ATTR = 'data-suggest-refused';

/** Review UI (docs/design/suggestions.md §8): the top-bar button with its open count, its panel, and each card with
 * its record id and status; the active card (opened from a painted suggestion) carries `data-suggestion-active`. */
export const SUGGESTIONS_BUTTON_ATTR = 'data-suggestions-button';
export const SUGGESTIONS_PANEL_ATTR = 'data-suggestions-panel';
export const SUGGESTION_CARD_ATTR = 'data-suggestion-card';
export const SUGGESTION_ID_ATTR = 'data-suggestion-id';
export const SUGGESTION_STATUS_ATTR = 'data-suggestion-status';
export const SUGGESTION_ACTIVE_ATTR = 'data-suggestion-active';
/** Each row of a card: `insert`, `delete` or `change`. */
export const SUGGESTION_ROW_ATTR = 'data-suggestion-row';

/** The body editor root Lexical renders. */
export const LEXICAL_EDITOR_SELECTOR = '[data-lexical-editor="true"]';

/** The doc socket path; invariant 3 counts only these. */
export const DOC_SOCKET_PATH = '/parties/doc-d-o/';

/** History (A§14, T6.3): the top-bar button, the view occupying the pane (`loading`, `error`, `empty` or `ready`),
 * each version row (its kind, with `data-version-id`), the selected version's content (`view` or `diff`) and the
 * version's whole title inside it. */
export const HISTORY_BUTTON_ATTR = 'data-history-button';
/** History's dot (A§14): on More actions and its Version history row while someone else changed the note unseen. */
export const HISTORY_DOT_ATTR = 'data-history-dot';
/** A deletion event's row in History's list, and its id (A§14). */
export const REMOVAL_ROW_ATTR = 'data-removal-row';
export const REMOVAL_ID_ATTR = 'data-removal-id';
/** A removed passage, marked where it was in the note an event shows; its value is the passage's index. */
export const REMOVED_PASSAGE_ATTR = 'data-removed-passage';
export const HISTORY_VIEW_ATTR = 'data-history-view';
export const HISTORY_VIEW_STATES = ['loading', 'error', 'empty', 'ready'] as const;
export type HistoryViewState = (typeof HISTORY_VIEW_STATES)[number];
export const VERSION_ROW_ATTR = 'data-version-row';
export const VERSION_ID_ATTR = 'data-version-id';
export const VERSION_CONTENT_ATTR = 'data-version-content';
export const VERSION_TITLE_ATTR = 'data-version-title';
export const VERSION_BADGE_ATTR = 'data-version-badge';
/** The band naming who restored an earlier version of the note while it was open here (T9.4). */
export const RESTORE_NOTICE_ATTR = 'data-restore-notice';
/** Moss's floating feedback pill in a note pane, e.g. "Restored version" with Undo (T9.4). */
export const ACTION_FEEDBACK_ATTR = 'data-action-feedback';
