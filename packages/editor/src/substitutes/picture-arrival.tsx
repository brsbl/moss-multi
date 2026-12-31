// Substituted for apps/web's host/media/picture-arrival.tsx in the editor bundle (A§2.1). An editor's pictures are its
// host's files, never a shared note's uploads still on their way (web-asset-url.ts), so one that fails to load shows
// moss's message at once, and the arrival checks stay out of the bundle.
import { useRef, type JSX, type RefObject } from 'react';

/** apps/web's PictureArrival: never waiting. */
interface PictureArrival { waiting: boolean; loading: boolean; failed: () => void; loaded: () => void; place: RefObject<HTMLDivElement | null> }

export function usePictureArrival(_src: string, _reload: () => void, missing: () => void): PictureArrival {
  const place = useRef<HTMLDivElement | null>(null);
  return { waiting: false, loading: false, failed: missing, loaded: () => undefined, place };
}

export const PictureLoading = (): JSX.Element | null => null;
