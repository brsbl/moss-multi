// Where the app is not the site itself (the bb plugin), a link pill to a note on the Moss site opens that note here,
// in place, instead of Moss's in-app browser, which would frame the site inside the app. Read from Moss's DOM, so
// Moss's pill is unchanged; its own buttons (copy) and every other link keep their behaviour.
const PILL = '[data-embed-pill-url]';

/** The site note a press on a pill opens, or null when the press is not on one. */
export function pressedSiteNote(target: Element | null, isSiteNote: (url: string) => boolean): string | null {
  if (!target || target.closest('button')) return null;
  const url = target.closest(PILL)?.getAttribute('data-embed-pill-url');
  return url && isSiteNote(url) ? url : null;
}

export function installSiteLinks(isSiteNote: (url: string) => boolean, open: (url: string) => void): () => void {
  const take = (event: Event) => {
    const url = pressedSiteNote(event.target instanceof Element ? event.target : null, isSiteNote);
    if (!url) return;
    event.preventDefault();
    event.stopPropagation();
    open(url);
  };
  const onClick = (event: MouseEvent) => {
    if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) take(event);
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Enter') take(event);
  };
  window.addEventListener('click', onClick, true);
  window.addEventListener('keydown', onKey, true);
  return () => {
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onKey, true);
  };
}
