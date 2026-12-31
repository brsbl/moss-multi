// Substituted for apps/web's comment adapter (host/comments/adapter.ts) in the editor bundle. The adapter puts moss's
// comment UI over a shared note's comments (comments.md §12); the editor saves moss's comments.json and binds no shared
// note, so every seam asks `bound` and takes moss's own path. Each answer here is the one the adapter gives an editor
// with no binding, and the shared-note code (the REST API, the painter, held words, picture areas) stays out of the bundle.
import type { LexicalEditor } from 'lexical';

/** packages/protocol's dom-contract, which this package does not depend on (comments.test.ts holds them equal). */
const COMMENT_HELD_ATTR = 'data-comment-held';
const KEEPS_THREAD_ATTR = 'data-keeps-thread';

export type DraftSlot = 'root' | `reply:${string}` | `edit:${string}`;
export type Completion = { ok: true } | { ok: false; error: string };

type Editor = LexicalEditor;
const none = (): void => undefined;
const never = (): (() => void) => none;

export const bound: (editor: Editor) => boolean = () => false;
export const useNoteBound: (noteId: string) => boolean = () => false;
export const commentsAtPoint: (editor: Editor, x: number, y: number) => string[] = () => [];
export const setActive: (editor: Editor, id: string | null) => void = none;
export const setHover: (editor: Editor, id: string | null) => void = none;
export const subscribePaint: (editor: Editor, listener: () => void) => () => void = never;
export const trackCommentHover: (editor: Editor, root: HTMLElement, onHit: (ids: string[]) => void) => () => void = never;
export const stashCommentSelection: (editor: Editor) => void = none;
export const stashCommentBlock: (editor: Editor, nodeKey: string) => void = none;
export const createFromCommand: (editor: Editor, payload: { text: string; nodeKey?: string }) => boolean | null = () => null;
export const usePictureChanged: (noteId: string, id: string | undefined) => boolean = () => false;
export const pickPictureArea: (editor: Editor, payload: { nodeKey: string; picked?: boolean }, reopen: () => void) => boolean = () => false;
export const liveAnchorIds: (editor: Editor) => string[] | null = () => null;
export const targets: (editor: Editor) => { commentId: string; top: number }[] | null = () => null;
export const anchorTarget: (editor: Editor, commentId: string) => { element: HTMLElement; nodeKey: string } | null = () => null;
export const commentsOnDecorator: (editor: Editor, nodeKey: string, at?: { clientX: number; clientY: number }) => string[] = () => [];
export const clearOfArea = (...[, , icon]: [Editor, string, DOMRect]): DOMRect => icon;
export const detachedRect: (editor: Editor) => null = () => null;
export const mutate: (editor: Editor, op: unknown) => boolean = () => false;
export const react: (noteId: string, commentId: string, emoji: string, on: boolean) => void = none;
export const isMine: (comment: unknown) => boolean = () => false;
export const submitted: (noteId: string, slot: DraftSlot) => Promise<Completion> | null = () => null;
export const failedDraftText: (noteId: string, slot: DraftSlot) => string | null = () => null;
export const failedReplies: (noteId: string, slot: DraftSlot) => { id: string; text: string }[] = () => [];
export const handBack: (...args: unknown[]) => boolean = () => false;
export const carrying = <T>(...[, , , send]: [string, string, Iterable<string>, () => T]): T => send();
export const editNeedsSave = (...[, , text, stored]: [string, string, string, string]): boolean => text !== stored;
export const onDraftFailed: (docId: string, slot: DraftSlot, listener: () => void) => () => void = never;
export const draftKeyOf = (noteId: string, key: string): string => noteId + ':' + key;
export const keepBox: (noteId: string, box: string, opening: string, text: string) => void = none;
export const newOpening = (): string => '';
export const followOpen: (...args: unknown[]) => null = () => null;
export const lostUnder: (...args: unknown[]) => null = () => null;
export const stillConfirming: (...args: unknown[]) => boolean = () => true;

/** The person at the Mac owns their files (substitutes/access.ts), so they comment on every note, as on desktop. */
export const canComment: (noteId: string) => boolean = () => true;
export const useCanComment: (noteId: string) => boolean = () => true;
/** An unbound editor keeps moss's gate for a block header's Add comment: whether the body is editable. */
export const useBlockCanComment = (...[, editable]: [Editor, boolean]): boolean => editable;

/** Moss's popover asks these on every press, bound or not: a press on offered text or an area's edge keeps the thread open. */
export const heldControl = (target: EventTarget | null): boolean =>
  typeof Element !== 'undefined' && target instanceof Element && target.closest(`[${COMMENT_HELD_ATTR}], [${KEEPS_THREAD_ATTR}]`) !== null;
export const areaControl = (target: EventTarget | null): boolean => target instanceof Element && target.closest('[data-area-edge]') !== null;
