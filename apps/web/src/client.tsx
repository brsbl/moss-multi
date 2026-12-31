// Client entry, in moss main.tsx's order (A§4.3): Prism first, then moss's prism-setup, then hydration. Fonts and
// moss's styles.css load ahead of this script through the root route's stylesheet, in the same order.
import './host/prism-global.ts';
import '@moss-desktop/renderer/editor/plugins/code-block/prism-setup';

import { CLIENT_BUILD_ATTR } from '@moss-multi/protocol/dom-contract';
import { StartClient } from '@tanstack/react-start/client';
import { StrictMode, startTransition } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { logCaughtError, quietLeftImport } from './host/ChunkReloadBoundary.tsx';
import { installClientProtocol } from './host/client-protocol.ts';
import { runNativeMenuCommand } from './host/media/image-menu.ts';
import { installNotePopState } from './host/note-popstate.ts';
import { platform } from './host/platform/index.ts';
import { BUILD } from './provenance.ts';

// Stamped before React mounts.
document.documentElement.setAttribute(CLIENT_BUILD_ATTR, `${BUILD.commit}:${BUILD.clientHash}`);
// Before anything fetches: the host routes the page's own calls where it serves them (platform/types.ts), and every API
// call names this bundle's client protocol (rule 10) on the app's own path.
platform.install({
  command: runNativeMenuCommand,
  mayLeave: () => import('./host/reload-guard.ts').then(({ mayLeave }) => mayLeave()),
});
installClientProtocol();
// An import a reload cut off while the page still loaded its code is not an error (ChunkReloadBoundary.tsx).
window.addEventListener('unhandledrejection', quietLeftImport);
// Before the router: Back and Forward between notes never reach it (T9.19).
installNotePopState();

startTransition(() => {
  hydrateRoot(
    document,
    <StrictMode>
      <StartClient />
    </StrictMode>,
    // A chunk the page's leave cut off is not an error to log (ChunkReloadBoundary.tsx).
    { onCaughtError: logCaughtError },
  );
});
