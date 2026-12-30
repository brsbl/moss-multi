// A picture the note names before its file reaches the server (an agent writes the note, then uploads; deviation 51).
// While the note's asset route answers 404 the picture's place shows a loading shape and asks again after longer
// gaps, for about two minutes, then gives up to moss's "could not be found". The file arriving in that time shows the
// picture, with no reload. Any other answer, or a picture that is not the note's upload, gives up at once.
import { useCallback, useEffect, useRef, useState, type JSX, type MouseEvent as ReactMouseEvent } from 'react';
import { parseWebAssetUrl } from '@moss-multi/host/media/web-asset-url';

/** The waits between asks, about two minutes in all. */
export const ARRIVAL_GAPS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000];

/** What one ask's answer means: the file is there, not yet, or will not come. */
export function arrivalOf(status: number | 'offline'): 'arrived' | 'not-yet' | 'missing' {
  if (status === 'offline' || status === 404) return 'not-yet';
  return status >= 200 && status < 400 ? 'arrived' : 'missing';
}

export interface PictureArrival {
  /** True while the picture waits for its file: its place shows PictureLoading. */
  waiting: boolean;
  /** The picture's error: waits for the file when it may still come, or calls `missing`. */
  failed: () => void;
}

/**
 * `reload` shows the picture again once its file is there; `missing` is moss's "could not be found". A new `src`
 * starts over.
 */
export function usePictureArrival(src: string, reload: () => void, missing: () => void): PictureArrival {
  const [waiting, setWaiting] = useState(false);
  const asks = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef({ reload, missing });
  latest.current = { reload, missing };

  useEffect(() => {
    asks.current = 0;
    setWaiting(false);
    return () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [src]);

  const ask = useCallback(async () => {
    let status: number | 'offline';
    try {
      status = (await fetch(src, { method: 'HEAD', credentials: 'same-origin', cache: 'no-store' })).status;
    } catch {
      status = 'offline';
    }
    const answer = arrivalOf(status);
    if (answer === 'arrived') {
      setWaiting(false);
      latest.current.reload();
    } else if (answer === 'missing' || asks.current >= ARRIVAL_GAPS.length) {
      setWaiting(false);
      latest.current.missing();
    } else {
      setWaiting(true);
      timer.current = setTimeout(() => void ask(), ARRIVAL_GAPS[asks.current++]);
    }
  }, [src]);

  const failed = useCallback(() => {
    if (!parseWebAssetUrl(src)) latest.current.missing();
    else void ask();
  }, [src, ask]);

  return { waiting, failed };
}

/**
 * The picture's place while it waits: the picture's rounded shape in moss's soft loading gray (ChartNode's skeleton),
 * pulsing unless motion is turned off, as wide as its cell or the page at 4:3. Its size is not known before the file
 * arrives: the note keeps none, and the server has no record yet.
 */
export function PictureLoading({ nodeKey, onClick }: { nodeKey: string; onClick: (event: ReactMouseEvent) => void }): JSX.Element {
  return (
    <div className="my-6" data-block-decorator-key={nodeKey} onClick={onClick}>
      <div className="mx-auto w-full max-w-canvas-prose">
        <div
          role="img"
          aria-label="Loading picture"
          aria-busy="true"
          data-picture-loading=""
          className="aspect-[4/3] max-h-canvas-image w-full animate-pulse rounded-lg bg-border-default motion-reduce:animate-none"
        />
      </div>
    </div>
  );
}
