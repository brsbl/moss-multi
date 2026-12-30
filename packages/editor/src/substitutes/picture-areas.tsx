// Substituted for apps/web's picture-area layer (host/comments/PictureAreas.tsx) in the editor bundle. A comment on
// part of a picture lives on a shared note's server record (comments.md §15); the editor saves moss's comments.json,
// which has no shared note behind it, so a picture there has no areas to draw and Add comment opens moss's box at once.
import type { JSX, RefObject } from 'react';

export function PictureAreas(_props: { nodeKey: string; image: RefObject<HTMLImageElement | null> }): JSX.Element | null {
  return null;
}
