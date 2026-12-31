// Vendored moss modules the host imports through vite's @moss-desktop alias. Declared here so apps/web's
// typecheck stops at the vendor boundary: moss's own tsconfig checks moss upstream, and the vendor tree stays
// byte-identical (A§2.1).
declare module '@moss-desktop/renderer/editor/plugins/code-block/prism-setup' {}

declare module '@moss-desktop/renderer/App' {
  import type { ComponentType } from 'react';
  const App: ComponentType;
  export default App;
}

declare module '@moss-desktop/renderer/editor/components/block-node-primitives' {
  import type { JSX, MouseEvent, ReactNode } from 'react';
  export function BlockNodeShell(props: {
    selected: boolean;
    beforeLabel: string;
    afterLabel: string;
    onGapClick?: (position: 'before' | 'after') => (event: MouseEvent) => void;
    children: ReactNode;
    className?: string;
  }): JSX.Element;
}

declare module '@moss-desktop/renderer/editor/components/ImageLightbox' {
  import type { PrimitiveAtom } from 'jotai';
  export type LightboxScope = 'global' | `canvas:${string}`;
  export type LightboxState =
    | null
    | { kind: 'image'; src: string; scope?: LightboxScope }
    | { kind: 'carousel'; sources: string[]; index: number; scope?: LightboxScope };
  export const lightboxSrcAtom: PrimitiveAtom<LightboxState>;
  export const CANVAS_LIGHTBOX_SCOPE_ATTR: 'data-moss-lightbox-scope';
}

declare module '@moss-desktop/renderer/api/electron' {
  import type { SaveInput } from './media/uploads.ts';
  export const imagesApi: { save: { invoke(input: SaveInput): Promise<{ relativePath: string }> } };
}

declare module '@moss-desktop/renderer/editor/nodes/ImageNode' {
  import type { LexicalNode } from 'lexical';
  export function $createImageNode(src: string, altText?: string): LexicalNode;
  export function $isImageNode(node: LexicalNode | null | undefined): node is LexicalNode & { getSrc(): string };
}

declare module '@moss-desktop/renderer/editor/nodes/VideoNode' {
  import type { LexicalNode } from 'lexical';
  export function $createVideoNode(src: string, altText?: string): LexicalNode;
  export function $isVideoNode(node: LexicalNode | null | undefined): node is LexicalNode & { getSrc(): string };
}

declare module '@moss-desktop/renderer/error-analytics' {
  export function installRendererErrorAnalytics(): void;
}

declare module '@moss-desktop/renderer/PdfExportApp' {
  import type { ComponentType } from 'react';
  const PdfExportApp: ComponentType;
  export default PdfExportApp;
}

declare module '@moss-desktop/renderer/editor/utils/note-link-clipboard' {
  export interface MossNoteLinkClipboardPayload {
    noteId: string;
    noteTitle: string;
    wikiLink: string;
  }
  export function buildCopyNoteLinkClipboardData(input: {
    noteId: string;
    noteTitle: string;
    folderPath?: string | null;
    filesystemPath?: string | null;
    headingText?: string | null;
  }): { payload: MossNoteLinkClipboardPayload; plainText: string };
  export function buildMossNoteLinkClipboardHtml(payload: MossNoteLinkClipboardPayload): string;
}

declare module '@moss-desktop/common/embed-iframe-policy' {
  export type EmbedIframeRiskProfile = 'local-html-preview' | 'remote-oembed-preview' | 'remote-social-embed' | 'remote-video' | 'remote-webpage';
  export function getEmbedIframePolicy(riskProfile: EmbedIframeRiskProfile): {
    riskProfile: EmbedIframeRiskProfile;
    sandbox: string;
    referrerPolicy?: import('react').HTMLAttributeReferrerPolicy;
    loading?: 'lazy' | 'eager';
    allow?: string;
    allowFullScreen?: boolean;
  };
}

// The pane's paste handlers and content transforms, which a Suggest-mode paste also runs on a copy (suggest/paste-stack.ts).
declare module '@moss-desktop/renderer/editor/MarkdownEditor' {
  import type { LinkMatcher } from '@lexical/link';
  import type { LexicalEditor } from 'lexical';
  export const AUTOLINK_MATCHERS: LinkMatcher[];
  export function registerPasteFormattingHandlers(editor: LexicalEditor): () => void;
}

declare module '@moss-desktop/renderer/editor/AutoArrowPlugin' {
  import type { LexicalEditor } from 'lexical';
  export function registerAutoArrow(editor: LexicalEditor): () => void;
}

declare module '@moss-desktop/renderer/editor/plugins/TableColumnLayoutPlugin' {
  /** Moss's narrowest table column. */
  export const TABLE_MIN_COLUMN_WIDTH_PX: number;
  /** Lays out the editor's tables; a test mounts it inside a composer. */
  export function TableColumnLayoutPlugin(): null;
}

declare module '@moss-desktop/renderer/editor/plugins/SafePastePlugin' {
  import type { LexicalEditor } from 'lexical';
  export function registerSafePaste(editor: LexicalEditor): () => void;
}

declare module '@moss-desktop/renderer/editor/plugins/WebpageEmbedPastePlugin' {
  import type { LexicalEditor } from 'lexical';
  export function registerWebpageEmbedPaste(editor: LexicalEditor): () => void;
}

declare module '@moss-desktop/common/web-embed-url' {
  export function resolveRemoteWebSurfaceUrl(text: string): string;
}

declare module '@moss-desktop/common/web-embed-preview' {
  export type WebEmbedPreviewMetadata = Record<string, string | number | boolean | null>;
  export interface WebEmbedPreviewDescriptor { normalizedUrl: string; urlHash: string; cacheKey: string }
  export interface WebEmbedPreviewResult {
    kind: 'web-embed-preview';
    sourceKey: string;
    sourceSignature: string;
    cacheKey: string;
    status: 'resolved' | 'fallback' | 'failed';
    assetRelativePath?: string;
    html?: string;
    metadata?: WebEmbedPreviewMetadata;
    generatedAt?: string;
    expiresAt?: string;
    errorCode?: string;
  }
  export function getWebEmbedPreviewDescriptor(url: string): WebEmbedPreviewDescriptor | null;
  export function createWebEmbedFallbackMetadata(normalizedUrl: string, extras?: WebEmbedPreviewMetadata): WebEmbedPreviewMetadata;
  export function createWebEmbedPreviewResult(input: {
    descriptor: WebEmbedPreviewDescriptor;
    status: WebEmbedPreviewResult['status'];
    assetRelativePath?: string;
    metadata?: WebEmbedPreviewMetadata;
    generatedAt?: string;
    expiresAt?: string;
  }): WebEmbedPreviewResult;
}

declare module '@moss-desktop/renderer/editor/utils/editorUpdateTags' {
  export const DIRTY_TRACKER_DERIVED_TAGS: ReadonlySet<string>;
}

// Moss's note and split atoms, as the one-doc-per-tab and split-leave unit tests drive them (A§10.1).
declare module '@moss/shared/state/atoms' {
  import type { WritableAtom } from 'jotai';
  export const syncNoteEntityAtom: WritableAtom<null, [{ noteId: string; updates: { title?: string; updatedAt?: number } }], void>;
  export const activeNoteIdAtom: WritableAtom<string | null, [string | null], void>;
  export const lastViewedNoteIdAtom: WritableAtom<string | null, [string | null], void>;
  export const activeNoteSelectionAtom: import('jotai').Atom<{ storedId: string | null; derived: boolean }>;
  export const activeFolderPathAtom: WritableAtom<string, [string], void>;
  export const revealFolderPathAtom: WritableAtom<null, [string | null | undefined], void>;
  export const hydrateNotesAtom: WritableAtom<null, [], Promise<void>>;
  /** A note's record as moss's note store holds it (T9.54: the boot puts a share link's note there). */
  export function mapNoteMetadataToNoteEntity(record: { id: string; title: string; createdAt: number; updatedAt: number }): object;
  export const splitTabNoteIdAtom: WritableAtom<string | null, [string | null], void>;
  export const focusedNoteIdAtom: import('jotai').Atom<string | null>;
  export const openSplitTabAtom: WritableAtom<null, [string], void>;
  export const splitNavigateToNoteAtom: WritableAtom<null, [string], void>;
  export const splitGoBackAtom: WritableAtom<null, [], void>;
  export const splitGoForwardAtom: WritableAtom<null, [], void>;
  export const closeSplitPaneAtom: WritableAtom<null, ['left' | 'right'], void>;
  export const openBrowserSplitAtom: WritableAtom<null, [{ url: string }], void>;
}

declare module '@moss/shared/state/note-atoms' {
  import type { PrimitiveAtom } from 'jotai';
  export function noteEntityAtom(noteId: string): PrimitiveAtom<object | null>;
  export function noteFrontmatterAtom(noteId: string): PrimitiveAtom<Record<string, unknown> | null>;
  export function frontmatterDirtySignalAtom(noteId: string): PrimitiveAtom<number>;
  export const noteIdsAtom: PrimitiveAtom<Set<string>>;
  export const removeNoteEntityAtom: import('jotai').WritableAtom<null, [string], Promise<void>>;
  export const activeNotesAtom: import('jotai').Atom<{ id: string }[]>;
  export function noteCommentsMapAtom(noteId: string): PrimitiveAtom<Record<string, object>>;
  export function commentThreadFilterAtom(noteId: string): PrimitiveAtom<'open' | 'resolved' | 'all'>;
}

// moss's comment composer and selection-bar primitives, which the read-only comment tools reuse (T4.3).
declare module '@moss-desktop/renderer/editor/components/CommentInputPopover' {
  import type { JSX } from 'react';
  export function CommentInputPopover(props: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    anchorRect: { x: number; y: number; width: number; height: number } | null;
    anchorSide?: 'bottom' | 'top';
    anchorAlign?: 'start' | 'end';
    onCreate: (text: string, imageUrls?: string[]) => boolean;
    noteId: string;
    collisionBoundary?: Element | null;
  }): JSX.Element;
}

declare module '@moss-desktop/renderer/editor/plugins/CommentPlugin' {
  import type { PrimitiveAtom } from 'jotai';
  import type { LexicalCommand } from 'lexical';
  export function commentInputStateAtom(noteId: string): PrimitiveAtom<{
    open: boolean;
    anchorRect: { x: number; y: number; width: number; height: number } | null;
    targetNodeKey?: string;
    selectedText?: string;
  }>;
  export const OPEN_BLOCK_COMMENT_COMMAND: LexicalCommand<{ nodeKey: string }>;
  export interface CommentDraft { text: string; imageUrls?: string[]; savedAt: number }
  export const commentDraftAtom: PrimitiveAtom<Map<string, CommentDraft>>;
}

declare module '@moss-desktop/renderer/editor/components/SelectionToolbarPrimitives' {
  import type { CSSProperties, ForwardRefExoticComponent, HTMLAttributes, JSX, RefAttributes } from 'react';
  export const SELECTION_TOOLBAR_BUTTON_BASE_CLASS: string;
  export const SELECTION_TOOLBAR_BUTTON_IDLE_CLASS: string;
  export const SelectionToolbarShell: ForwardRefExoticComponent<HTMLAttributes<HTMLDivElement> & { style?: CSSProperties } & RefAttributes<HTMLDivElement>>;
  export function SelectionToolbarInner(props: HTMLAttributes<HTMLDivElement>): JSX.Element;
}

// @lexical/react 0.48.0's collaboration plugin, vendored with moss-multi seams (A§10.2), through vite's alias.
declare module '@moss-multi/lexical-react/LexicalCollaborationPlugin' {
  import type { ExcludedProperties, Provider, SyncCursorPositionsFn } from '@lexical/yjs';
  import type { JSX, RefObject } from 'react';
  import type { Doc } from 'yjs';
  export function CollaborationPlugin(props: {
    id: string;
    providerFactory: (id: string, yjsDocMap: Map<string, Doc>) => Provider;
    shouldBootstrap: boolean;
    username?: string;
    cursorColor?: string;
    cursorsContainerRef?: RefObject<HTMLElement | null>;
    excludedProperties?: ExcludedProperties;
    awarenessData?: object;
    syncCursorPositionsFn?: SyncCursorPositionsFn;
  }): JSX.Element;
}

// moss's DS primitives the host surfaces compose (T0.10), typed as moss declares them.
declare module '@moss/shared/components/ui/button' {
  import type { ButtonHTMLAttributes, ForwardRefExoticComponent, RefAttributes } from 'react';
  export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
    variant?: 'default' | 'danger' | 'secondary' | 'outline' | 'ghost' | 'link' | 'stop' | null;
    size?: 'default' | 'sm' | 'lg' | 'icon' | null;
    asChild?: boolean;
  }
  export const Button: ForwardRefExoticComponent<ButtonProps & RefAttributes<HTMLButtonElement>>;
}

declare module '@moss/shared/components/ui/card' {
  import type { ForwardRefExoticComponent, HTMLAttributes, RefAttributes } from 'react';
  export const Card: ForwardRefExoticComponent<HTMLAttributes<HTMLDivElement> & RefAttributes<HTMLDivElement>>;
}

declare module '@moss/shared/components/ui/dropdown-menu' {
  import type { ButtonHTMLAttributes, ComponentType, ForwardRefExoticComponent, HTMLAttributes, ReactNode, RefAttributes, RefObject } from 'react';
  export const DropdownMenu: ComponentType<{ children: ReactNode; open?: boolean; onOpenChange?: (open: boolean) => void; modal?: boolean; orientation?: 'horizontal' | 'vertical' }>;
  export const DropdownMenuTrigger: ForwardRefExoticComponent<ButtonHTMLAttributes<HTMLButtonElement> & { asChild?: boolean } & RefAttributes<HTMLElement>>;
  type Placement = {
    align?: 'start' | 'center' | 'end';
    side?: 'top' | 'bottom' | 'left' | 'right';
    sideOffset?: number;
    alignOffset?: number;
    collisionPadding?: number;
    anchor?: RefObject<Element | null>;
    onCloseAutoFocus?: (event: Event) => void;
  };
  export const DropdownMenuContent: ComponentType<HTMLAttributes<HTMLDivElement> & Placement>;
  export const DropdownMenuSubContent: ComponentType<HTMLAttributes<HTMLDivElement> & Placement>;
  export const DropdownMenuItem: ComponentType<Omit<HTMLAttributes<HTMLDivElement>, 'onSelect'> & { onSelect?: (event: Event) => void }>;
  export const DropdownMenuSeparator: ComponentType<HTMLAttributes<HTMLDivElement>>;
  export const DropdownMenuLabel: ComponentType<HTMLAttributes<HTMLDivElement>>;
  export const DropdownMenuRadioGroup: ComponentType<{ children: ReactNode; value?: string; onValueChange?: (value: string) => void }>;
  export const DropdownMenuRadioItem: ComponentType<HTMLAttributes<HTMLDivElement> & { value: string; closeOnClick?: boolean }>;
  export const DropdownMenuSub: ComponentType<{ children: ReactNode }>;
  export const DropdownMenuSubTrigger: ComponentType<HTMLAttributes<HTMLDivElement>>;
}

// The notes list's context-menu item, which the folder "Share…" slot renders (T2.4).
declare module '@moss/shared/components/ui/context-menu' {
  import type { ComponentType, ForwardRefExoticComponent, HTMLAttributes, ReactElement, ReactNode, RefAttributes } from 'react';
  export const ContextMenu: ComponentType<{ children: ReactNode }>;
  export const ContextMenuTrigger: ForwardRefExoticComponent<{ render?: ReactElement } & RefAttributes<HTMLElement>>;
  export const ContextMenuContent: ComponentType<HTMLAttributes<HTMLDivElement> & { onCloseAutoFocus?: (event: Event) => void }>;
  export const ContextMenuItem: ComponentType<HTMLAttributes<HTMLDivElement> & { disabled?: boolean; onSelect?: (event: Event) => void }>;
}

declare module '@moss/shared/components/ui/input' {
  import type { ComponentProps, ForwardRefExoticComponent } from 'react';
  export const Input: ForwardRefExoticComponent<ComponentProps<'input'>>;
}

declare module '@moss/shared/components/ui/label' {
  import type { ForwardRefExoticComponent, LabelHTMLAttributes, RefAttributes } from 'react';
  export const Label: ForwardRefExoticComponent<LabelHTMLAttributes<HTMLLabelElement> & RefAttributes<HTMLLabelElement>>;
}

declare module '@moss-desktop/renderer/components/DialogDimOverlay' {
  import type { ComponentType } from 'react';
  export const DialogDimOverlay: ComponentType<{ className?: string }>;
}

declare module '@moss/shared/components/ui/use-note-pane-dialog-position' {
  import type { CSSProperties } from 'react';
  export function useNotePaneDialogPosition(options: { open: boolean; maxWidthPx: number }): CSSProperties | undefined;
}

// moss's modal frame (Settings' shell), which the Share dialog (T1.1) is built in.
declare module '@moss-desktop/renderer/components/ModalShell' {
  import type { ComponentType, ReactNode } from 'react';
  export const ModalShell: ComponentType<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: string;
    description: string;
    footer?: ReactNode;
    children: ReactNode;
  }>;
}

declare module '@moss/shared/components/ui/confirmation-dialog' {
  import type { ComponentType, ReactNode } from 'react';
  export const ConfirmationDialog: ComponentType<{
    open: boolean; onOpenChange: (open: boolean) => void;
    title: ReactNode; description?: ReactNode;
    confirmLabel?: string; cancelLabel?: string;
    onConfirm: () => void; onCancel?: () => void;
    variant?: 'default' | 'danger'; cancelAutoFocus?: boolean;
  }>;
}

declare module '@moss-desktop/renderer/editor/markdown/transformers' {
  export interface LocalLayoutMetadata {
    version: 1; tableCount: number; tables: { columnWidths?: number[] }[];
    tabGroupCount?: number; tabGroups?: { panelLabels: string[]; tabWidths?: (number | null)[] }[];
  }
  export function $collectTableLayoutMetadata(): LocalLayoutMetadata;
  export function $collectTabGroupLayoutMetadata(): Pick<LocalLayoutMetadata, 'tabGroupCount' | 'tabGroups'>;
}

// The module a substitute replaces, at the pin (A§2.1; vite.config.ts `substitutes`).
declare module '@moss-pristine/asset-url' {
  export const REMOTE_URL_PATTERN: RegExp;
  export function normalizeLocalAssetPathForDisplay(src: string): string;
  export function toDisplaySrc(src: string, noteId?: string | null): string;
  export function fromDisplaySrc(src: string, currentNoteId?: string | null): string;
}

declare module '@moss-desktop/renderer/panels/notesPanelUtils' {
  /** moss's sidebar time: `timestamp` in seconds. */
  export function formatRelativeTime(timestamp: number): string;
}

// moss's editor, unbound and read-only, and its empty history state: the History view (T6.3).
declare module '@moss-desktop/renderer/editor/MarkdownEditor' {
  import type { ComponentType } from 'react';
  export const MarkdownEditor: ComponentType<{
    noteId: string;
    value: string;
    onChange: (...args: never[]) => void;
    placeholder?: string;
    readOnly?: boolean;
  }>;
}

declare module '@moss/shared/components/notes/VersionHistoryEmptyState' {
  import type { ReactNode } from 'react';
  export function VersionHistoryEmptyState(props: { className?: string; heading?: string; description?: string }): ReactNode;
}

// moss's Tooltip and Popover, which the Review switch and the Suggestions list are built from (T9.1).
declare module '@moss/shared/components/ui/tooltip' {
  import type { ComponentType, ReactNode } from 'react';
  export const TooltipProvider: ComponentType<{ children: ReactNode; delayDuration?: number }>;
  export const Tooltip: ComponentType<{ children: ReactNode }>;
  export const TooltipTrigger: ComponentType<{ children: ReactNode; asChild?: boolean }>;
  export const TooltipContent: ComponentType<{ children: ReactNode; side?: 'top' | 'bottom' | 'left' | 'right'; sideOffset?: number; className?: string }>;
}

declare module '@moss/shared/primitives' {
  import type { ComponentType, HTMLAttributes, ReactNode } from 'react';
  export const Popover: {
    Root: ComponentType<{ children: ReactNode; open?: boolean; onOpenChange?: (open: boolean) => void }>;
    Trigger: ComponentType<{ children: ReactNode; asChild?: boolean }>;
    Anchor: ComponentType<{ virtualRef?: import('react').RefObject<Element | null> }>;
    Portal: ComponentType<{ children: ReactNode }>;
    Content: ComponentType<HTMLAttributes<HTMLDivElement> & {
      align?: 'start' | 'center' | 'end';
      side?: 'top' | 'bottom' | 'left' | 'right';
      sideOffset?: number;
      collisionPadding?: number;
      onOpenAutoFocus?: (event: Event) => void;
      onCloseAutoFocus?: (event: Event) => void;
      onPointerDownOutside?: (event: Event) => void;
      onFocusOutside?: (event: Event) => void;
      onEscapeKeyDown?: (event: KeyboardEvent) => void;
    }>;
    Title: ComponentType<HTMLAttributes<HTMLHeadingElement>>;
  };
  // moss's dialog primitive, which the Share dialog's frame (ModalShell's) is built from.
  export const Dialog: {
    Root: ComponentType<{ children: ReactNode; open?: boolean; onOpenChange?: (open: boolean) => void }>;
    Portal: ComponentType<{ children: ReactNode }>;
    Content: ComponentType<HTMLAttributes<HTMLDivElement> & { 'data-remote-web-surface-blocking-dialog'?: string; onOpenAutoFocus?: (event: Event) => void }>;
    Title: ComponentType<HTMLAttributes<HTMLHeadingElement>>;
    Description: ComponentType<HTMLAttributes<HTMLParagraphElement>>;
    Close: ComponentType<HTMLAttributes<HTMLButtonElement>>;
  };
}

declare module '@moss-desktop/renderer/editor/utils/comment-import' {
  /** comments.json's entries as moss's thread view holds them, a part and its picture's name kept (comments.md §15). */
  export function hydrateComments(map: Record<string, Record<string, unknown>>, storedColors?: Record<string, number>): Record<string, Record<string, unknown> & { text: string; createdAt: number; updatedAt: number }>;
}

declare module '@moss-desktop/renderer/editor/utils/comment-export' {
  /** moss's comments back to comments.json's entries, a part and its picture's name kept (comments.md §15). */
  export function buildCommentMetadata(commentsMap: Record<string, { text: string; createdAt: number; updatedAt: number }>): Record<string, Record<string, unknown>>;
}

declare module '@moss-desktop/renderer/editor/utils/comment-mentions' {
  /** A comment's stored text in plain runs and mentions, each mention's `value` as a person reads it. */
  export const splitCommentMentionSegments: (text: string) => (
    | { type: 'text'; value: string }
    | { type: 'mention'; value: string; mentionType: 'folder' | 'note' | 'person'; mentionId?: string }
  )[];
}
