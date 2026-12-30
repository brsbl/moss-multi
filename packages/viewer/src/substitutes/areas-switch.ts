// Substituted for apps/web's picture-areas switch (host/comments/areas-switch.ts) in the viewer, which has no
// signed-in person and no switches: a comment on part of a picture shows on the whole picture, its off view.
export const PICTURE_AREAS = 'picture-areas';

export const pictureAreasOn = (): boolean => false;

export const subscribePictureAreas = (_listener: () => void): (() => void) => () => {};
