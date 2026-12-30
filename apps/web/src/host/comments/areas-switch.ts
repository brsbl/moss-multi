// The switch for comments on part of a picture (packages/protocol/src/experiments.ts, 'picture-areas'). Off, a comment
// on part of a picture paints, sits in the gutter and opens as an ordinary comment on the whole picture, and Add
// comment opens moss's box at once; its area stays on the server's record, so turning the switch on shows it again.
import { experimentOn, experiments } from '../experiments.ts';

export const PICTURE_AREAS = 'picture-areas';

/** Whether this person draws and sees parts of pictures, now. */
export const pictureAreasOn = (): boolean => experimentOn(PICTURE_AREAS);

/** Calls `listener` when any switch changes; returns the unsubscriber. */
export const subscribePictureAreas = (listener: () => void): (() => void) => experiments.subscribe(listener);
