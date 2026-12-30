// Substituted for apps/web's picture-areas switch (host/comments/areas-switch.ts) in the editor bundle, which has no
// signed-in person and no switches: a picture there has no areas (substitutes/picture-areas.tsx).
export const PICTURE_AREAS = 'picture-areas';

export const pictureAreasOn = (): boolean => false;

export const subscribePictureAreas = (_listener: () => void): (() => void) => () => {};
