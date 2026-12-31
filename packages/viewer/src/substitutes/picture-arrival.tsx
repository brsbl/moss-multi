// Substituted for apps/web's host/media/picture-arrival.tsx in the viewer bundle (A§2.1). The viewer only reads its
// pictures, so one that fails to load shows moss's message at once and nothing asks the server about it.
import { useRef, type JSX, type RefObject } from 'react';

/** apps/web's PictureArrival: never waiting. */
interface PictureArrival { waiting: boolean; loading: boolean; failed: () => void; loaded: () => void; place: RefObject<HTMLDivElement | null> }

export function usePictureArrival(_src: string, _reload: () => void, missing: () => void): PictureArrival {
  const place = useRef<HTMLDivElement | null>(null);
  return { waiting: false, loading: false, failed: missing, loaded: () => undefined, place };
}

export const PictureLoading = (): JSX.Element | null => null;
