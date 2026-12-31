// The row under the picture in Moss's full view (ImageLightbox's seam), for the actions on the picture shown. Under a
// finger it holds Comment (comments.md §15): the full view closes and the picture in the note waits for her to mark a
// part, or tap for all of it, as its bar's Add comment does. It acts on the block the picture came from
// (picture-touch.tsx's slides), only while that block still holds the picture and the picture on screen is it. On a
// mouse the row stays hidden (pictures.css): the picture's bar is a hover away.
import { useAtom } from 'jotai';
import { StickyNote } from 'lucide-react';
import { memo, useEffect, useReducer, useRef, type JSX } from 'react';
import { OPEN_BLOCK_COMMENT_COMMAND } from '@moss-desktop/renderer/editor/plugins/CommentPlugin';
import { lightboxSrcAtom } from '@moss-desktop/renderer/editor/components/ImageLightbox';
import { useBlockCanComment } from '../comments/adapter.ts';
import { shownSlide, type Slide } from './picture-touch.tsx';

/** The slide's block, while it is still in its note and still holds the picture the slide showed; else null. */
export function stillShows(slide: Slide): HTMLElement | null {
  const block = slide.editor.getElementByKey(slide.nodeKey);
  const img = block?.isConnected ? block.querySelector<HTMLImageElement>('img[data-note-picture]') : null;
  return img && (img.currentSrc || img.src) === slide.src ? block : null;
}

function CommentOnShown({ slide, close, redraw }: { slide: Slide; close: () => void; redraw: () => void }): JSX.Element | null {
  const canComment = useBlockCanComment(slide.editor, slide.editor.isEditable());
  if (!canComment) return null;
  return (
    <button
      type="button"
      data-lightbox-comment=""
      className="flex h-9 items-center gap-1.5 rounded-full border border-border-subtle bg-surface-floating px-3 text-sm text-ink-default shadow-sm"
      onClick={(event) => {
        event.stopPropagation();
        // Changed since it was drawn: the view stays, without Comment, and nothing else is aimed at.
        const block = stillShows(slide);
        if (!block) return redraw();
        close();
        // The picture in the note, in view, then its bar's Add comment: a part to mark, or a tap for all of it.
        block.scrollIntoView({ block: 'center' });
        slide.editor.dispatchCommand(OPEN_BLOCK_COMMENT_COMMAND, { nodeKey: slide.nodeKey });
      }}
    >
      <StickyNote className="h-4 w-4" aria-hidden="true" />
      Comment
    </button>
  );
}

/** Memoized: a pinch or a pan draws the full view again, and the row with it would look the picture up each time. */
export const LightboxActions = memo(function LightboxActions(): JSX.Element {
  const [state, setState] = useAtom(lightboxSrcAtom);
  const slide = shownSlide(state);
  const row = useRef<HTMLDivElement>(null);
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  // The picture on screen loading, and the note changing under the slide, draw the row again.
  useEffect(() => {
    if (!slide) return;
    const img = row.current?.parentElement?.querySelector('img');
    img?.addEventListener('load', redraw);
    const stop = slide.editor.registerUpdateListener(() => redraw());
    redraw();
    return () => {
      img?.removeEventListener('load', redraw);
      stop();
    };
  }, [slide]);
  // After a swipe the previous picture can stay on screen while the next loads: Comment waits for the one it is for.
  const img = row.current?.parentElement?.querySelector('img');
  const onScreen = !!slide && !!img && img.complete && img.naturalWidth > 0 && (img.currentSrc || img.src) === slide.src;
  return (
    // Above the picture, which a pinch scales over it.
    <div ref={row} data-lightbox-actions="" className="relative z-10 mt-2 items-center justify-center gap-2">
      {slide && onScreen && stillShows(slide) && <CommentOnShown slide={slide} close={() => setState(null)} redraw={redraw} />}
    </div>
  );
});
