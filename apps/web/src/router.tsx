import { createRouter } from '@tanstack/react-router';
import { getGlobalStartContext } from '@tanstack/react-start';
import { routeTree } from './routeTree.gen';
import { platform } from './host/platform/index.ts';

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
  return createRouter({ routeTree, scrollRestoration: true, ...history, ...(nonce ? { ssr: { nonce } } : {}) });
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
