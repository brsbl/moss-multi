// Substituted for apps/web's bb plugin host (host/platform/bb-plugin.ts) in the editor bundle: the editor is built for
// no host (platform/index.ts picks the bb plugin's only when MOSS_HOST is bb-plugin), so it never carries that one.
import type { HostPlatform } from '@moss-multi/host/platform/types';

export const bbPluginPlatform = undefined as unknown as HostPlatform;
