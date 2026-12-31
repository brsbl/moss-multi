// The row under the picture in Moss's full view (ImageLightbox's seam), for the actions on the picture shown. Under a
// finger it holds Comment (comments.md §15): the full view closes and the picture in the note waits for her to mark a
// part, or tap for all of it, as its bar's Add comment does. On a mouse the row stays hidden (pictures.css): the
// picture's bar is a hover away.
import { useAtom } from 'jotai';
import type { LexicalEditor } from 'lexical';
import { StickyNote } from 'lucide-react';
import type { JSX } from 'react';
import { OPEN_BLOCK_COMMENT_COMMAND } from '@moss-desktop/renderer/editor/plugins/CommentPlugin';
import { CANVAS_LIGHTBOX_SCOPE_ATTR, lightboxSrcAtom, type LightboxState } from '@moss-desktop/renderer/editor/components/ImageLightbox';
import { useBlockCanComment } from '../comments/adapter.ts';

interface Shown {
  editor: LexicalEditor;
  nodeKey: string;
  block: HTMLElement;
}

/**
 * The picture block the full view shows: the picture at the shown place among its note's pictures (as a tap opens it,
 * picture-touch.tsx's notePictures), or else the first with its source.
 */
function shownPicture(state: NonNullable<LightboxState>): Shown | null {
  if (typeof document === 'undefined') return null;
  const src = state.kind === 'carousel' ? state.sources[state.index] ?? '' : state.src;
  const scope = [...document.querySelectorAll(`[${CANVAS_LIGHTBOX_SCOPE_ATTR}]`)].find((element) => element.getAttribute(CANVAS_LIGHTBOX_SCOPE_ATTR) === state.scope);
  const images = [...(scope ?? document).querySelectorAll<HTMLImageElement>('img[data-note-picture]')];
  const same = (img: HTMLImageElement | undefined) => !!img && (img.currentSrc || img.src) === src;
  const at = state.kind === 'carousel' ? images[state.index] : undefined;
  const image = src ? (same(at) ? at : images.find(same)) : undefined;
  const block = image?.closest<HTMLElement>('[data-block-decorator-key]');
  const root = block?.closest('[data-lexical-editor]') as (HTMLElement & { __lexicalEditor?: LexicalEditor }) | null | undefined;
  const editor = root?.__lexicalEditor;
  const nodeKey = block?.getAttribute('data-block-decorator-key');
  return block && editor && nodeKey ? { editor, nodeKey, block } : null;
}

function CommentOnShown({ shown, close }: { shown: Shown; close: () => void }): JSX.Element | null {
  const canComment = useBlockCanComment(shown.editor, shown.editor.isEditable());
  if (!canComment) return null;
  return (
    <button
      type="button"
      data-lightbox-comment=""
      className="flex h-9 items-center gap-1.5 rounded-full border border-border-subtle bg-surface-floating px-3 text-sm text-ink-default shadow-sm"
      onClick={(event) => {
        event.stopPropagation();
        close();
        // The picture in the note, in view, then its bar's Add comment: a part to mark, or a tap for all of it.
        shown.block.scrollIntoView({ block: 'center' });
        shown.editor.dispatchCommand(OPEN_BLOCK_COMMENT_COMMAND, { nodeKey: shown.nodeKey });
      }}
    >
      <StickyNote className="h-4 w-4" aria-hidden="true" />
      Comment
    </button>
  );
}

export function LightboxActions(): JSX.Element {
  const [state, setState] = useAtom(lightboxSrcAtom);
  const shown = state ? shownPicture(state) : null;
  return (
    <div data-lightbox-actions="" className="mt-2 items-center justify-center gap-2">
      {shown && <CommentOnShown shown={shown} close={() => setState(null)} />}
    </div>
  );
}
