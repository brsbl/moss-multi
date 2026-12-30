// Where a web embed can't play in a frame (platform.inlineEmbeds false: bb's phone app hands any other site's frame
// to Safari, which leaves a dark box), a YouTube block keeps Moss's own preview, and tapping it opens the video
// outside instead of starting a player that would never show. Read from Moss's DOM, so Moss's block is unchanged.
const YOUTUBE_NODE = '[data-video-node-kind="youtube"]';
const THUMBNAIL = /^https:\/\/img\.youtube\.com\/vi\/([A-Za-z0-9_-]{6,20})\//;

/** The video a tap on a block's preview would play, or null when the tap is not on a preview. */
export function tappedVideo(target: Element | null): string | null {
  const node = target?.closest(YOUTUBE_NODE);
  // The overlay shows only while the preview stands in for the player.
  if (!node || !target || !node.querySelector('[data-video-play-overlay]')) return null;
  // The preview picture, or the frame around it that holds the play button; not the block's margins or controls.
  const thumbnail = target.closest('img') ?? target.querySelector(':scope > img');
  const id = thumbnail ? THUMBNAIL.exec(thumbnail.getAttribute('src') ?? '')?.[1] : undefined;
  return id ? `https://www.youtube.com/watch?v=${id}` : null;
}

export function installOutsidePlayer(open: (url: string) => void): () => void {
  const onClick = (event: MouseEvent) => {
    const url = tappedVideo(event.target instanceof Element ? event.target : null);
    if (!url) return;
    event.preventDefault();
    event.stopPropagation();
    open(url);
  };
  window.addEventListener('click', onClick, true);
  return () => window.removeEventListener('click', onClick, true);
}
