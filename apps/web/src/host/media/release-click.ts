// The click a press's release sends: a long press's (host/media/picture-touch.tsx, deviation 48), or a picture pick's
// (host/comments/PictureAreas.tsx).

/** How soon after a long press's release its click comes, at most. */
const CLICK_AFTER_UP = 400;

/**
 * Stops the click a long press's release sends, before any listener of the page sees it: it would open the full view
 * over the bar the press just showed. Only that click: a browser that sends none after a long press leaves the next
 * press to start afresh, so the tap after it is never taken for the release's click.
 */
export function swallowNextClick(): void {
  const stop = (event: MouseEvent) => {
    done();
    event.stopPropagation();
    event.preventDefault();
  };
  const done = () => {
    window.removeEventListener('click', stop, true);
    window.removeEventListener('pointerdown', done, true);
    clearTimeout(timer);
  };
  window.addEventListener('click', stop, true);
  window.addEventListener('pointerdown', done, true);
  const timer = setTimeout(done, CLICK_AFTER_UP);
}
