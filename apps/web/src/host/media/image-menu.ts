// moss's native-menu command channel (A§9 system; deviation 5), the one way commands reach the app: moss listens
// through `onNativeMenuCommand`; the image context menu (ImageContextMenu.tsx) fires "edit-image-alt-text" into it, and
// a host with a native menu fires its commands through HostApp.command (platform/types.ts), which is this.

const commands = new Set<(command: string) => void>();

/** moss's `system.onNativeMenuCommand`. */
export function onNativeMenuCommand(callback: (command: string) => void): () => void {
  commands.add(callback);
  return () => {
    commands.delete(callback);
  };
}

export function runNativeMenuCommand(command: string): void {
  for (const callback of [...commands]) callback(command);
}
