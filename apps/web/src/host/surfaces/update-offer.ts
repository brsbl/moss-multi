// What a client the server has moved past offers (platform.outdated): Reload where a reload loads the newer client; in an
// app that must itself be updated (Moss Next in bb pins its client), a reload loads this same one, so only what to do.
import { platform } from '../platform/index.ts';

export type UpdateOffer = { reload: true } | { reload: false; copy: string };

export const updateOffer = (): UpdateOffer =>
  platform.outdated === 'reload' ? { reload: true } : { reload: false, copy: platform.outdatedCopy ?? 'This app needs an update to keep editing.' };
