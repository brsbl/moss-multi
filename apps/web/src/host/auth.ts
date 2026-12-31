// This tab's auth store (host/auth-state.ts) wired to the page, and the guard for routes that need a session
// (A§4.2): no session goes to /login?next=, a failed lookup degrades in place and retries (R10). The store is
// written only in the browser; SSR asks the session server function directly.
import type { ParsedLocation } from '@tanstack/react-router';
import { useSyncExternalStore } from 'react';
import { lookupSession } from '../auth/session-fn.ts';
import { setAppState } from './app-state.ts';
import { createAuthStore, FRAME_HEADER, LOGIN_PATH, type AuthState, type SessionUser } from './auth-state.ts';
import { releaseKept } from './collab/unacked.ts';
import { armSessionFetch, sessionCallHeld, setSessionEnded } from './session-fetch.ts';
import { prepareSignOut, signedOutHere } from './sign-out-guard.ts';
import { leaveTo } from './navigation.ts';
import { appHere, appShareToken, platform } from './platform/index.ts';

/** True in a page another site frames: its session is the frame's own cookie (auth/frame.ts). */
export const inFrame = (): boolean => typeof window !== 'undefined' && window.self !== window.top;

export const auth = createAuthStore({
  lookup: () => lookupSession(),
  // Auth calls say when they come from a frame; the Worker heeds it on sign-in and sign-up, to answer with the frame's
  // cookie, and reads every other request by the cookies it carries (auth/frame.ts).
  fetch: (input, init) => fetch(input, inFrame() ? { ...init, headers: { ...(init?.headers as Record<string, string>), [FRAME_HEADER]: '1' } } : init),
  leave: leaveTo,
  setAppState,
  beforeSignOut: prepareSignOut,
  afterSignOut: signedOutHere,
  onHeld: sessionCallHeld,
});

// The host's API callers fetch through session-fetch.ts: a 401 that means the session ended ends this tab in place.
armSessionFetch(auth.sessionAware((input, init) => fetch(input, init)));
auth.subscribe((state) => setSessionEnded(state.status === 'signed-out' && state.ended === true));

if (typeof window !== 'undefined') {
  // A sign-out that ends signed in did not leave: a discard chosen at its confirm no longer stands.
  auth.subscribe(() => {
    if (auth.get().status === 'signed-in') releaseKept(false);
  });
  // A degraded tab retries at once when the network or the tab comes back.
  const retryIfDegraded = () => {
    if (auth.get().status === 'degraded') auth.retryNow();
  };
  window.addEventListener('online', retryIfDegraded);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') retryIfDegraded();
  });
}

const UNKNOWN: AuthState = { status: 'unknown' };

export function useAuthState(): AuthState {
  return useSyncExternalStore(auth.subscribe, auth.get, () => UNKNOWN);
}

/**
 * `beforeLoad` for routes that render the moss shell; they run with `ssr: false`, so this runs in the browser,
 * usually while React is still hydrating. No session leaves for the server-rendered card as a document load: a
 * router redirect mid-hydration swaps the tree under React (hydration errors 418/422 in WebKit).
 */
export async function requireSession({ location }: { location: ParsedLocation }): Promise<{ user: SessionUser }> {
  const user = await auth.resolve();
  if (user) return { user };
  leaveTo(`${LOGIN_PATH}?next=${encodeURIComponent(platform.kind === 'web' ? location.href : appHere())}`);
  return new Promise<never>(() => undefined); // the document is being replaced
}

/** `beforeLoad` for routes a share link opens (`/d`, `/f`): a `?share=` URL needs no session (A§4.2, A§7). */
export async function requireSessionOrLink({ location }: { location: ParsedLocation }): Promise<{ user: SessionUser | null }> {
  if (!(platform.kind === 'web' ? new URL(location.href, 'http://moss.invalid').searchParams.get('share') : appShareToken())) return requireSession({ location });
  return { user: await auth.resolve() };
}
