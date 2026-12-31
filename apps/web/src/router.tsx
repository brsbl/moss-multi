import { createRouter } from '@tanstack/react-router';
import { getGlobalStartContext } from '@tanstack/react-start';
import { routeTree } from './routeTree.gen';
import { platform } from './host/platform/index.ts';
import { SessionPending } from './host/surfaces/SessionFrame.tsx';

/**
 * A build for another app serves one page shell made ahead of time (vite.config.ts MOSS_BASE_PATH), and the shell holds
 * the pending frame of the `/` route. The first render must be that frame on every route, so a route with none of its
 * own (/login) shows it too, or React finds the page does not match and draws it again. Every route is rendered in the
 * browser, as `/` is: a route left rendering as if from the server fails hydration when it redirects (/login signed in).
 */
const SHELL_BUILT = typeof import.meta.env !== 'undefined' && import.meta.env.MOSS_HOST !== undefined && import.meta.env.MOSS_HOST !== 'web';

/**
 * The request's CSP nonce (SP13): server.ts mints it and passes it as Start's request context; the router stamps it
 * on every script it renders. The client reads it back from the csp-nonce meta the router emits.
 */
function requestNonce(): string | undefined {
  if (!import.meta.env.SSR) return undefined;
  try {
    return (getGlobalStartContext() as { nonce?: string } | undefined)?.nonce;
  } catch {
    return undefined;
  }
}

export function getRouter() {
  const nonce = requestNonce();
  // A host that keeps the app's address somewhere other than the page's path gives the router its own history.
  const history = platform.history && !import.meta.env.SSR ? { history: platform.history() } : {};
  return createRouter({
    routeTree,
    scrollRestoration: true,
    ...history,
    ...(nonce ? { ssr: { nonce } } : {}),
    ...(SHELL_BUILT ? { defaultSsr: false, defaultPendingComponent: SessionPending, defaultPendingMinMs: 0 } : {}),
  });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
