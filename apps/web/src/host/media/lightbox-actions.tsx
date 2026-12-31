// The row under the picture in Moss's full view (ImageLightbox's seam), for the actions on the picture shown. It holds
// none yet; under a finger styles.css keeps its room, so the picture and its count stay clear of what goes here.
import type { JSX } from 'react';

export function LightboxActions(): JSX.Element {
  return <div data-lightbox-actions="" className="mt-2 items-center justify-center gap-2" />;
}
