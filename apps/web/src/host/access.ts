// The tab's knowledge of its role on each doc (A§8): from the workspace listing, a create, or GET /api/docs/:id. The
// pane gates editing on it and the top bar offers Share on it; both read roles.ts, as the server does.
import { isRole, type Role } from '@moss-multi/protocol/roles';
import { useEffect, useSyncExternalStore } from 'react';
import { refusedAsOutdated, reportOutdated } from './client-protocol.ts';
import { heldRead } from './leave.ts';
import { appShareToken } from './platform/index.ts';

/** A doc's listing fields as `GET /api/docs/:id` returns them (epoch ms). */
export interface AccessibleDoc {
  id: string;
  folderId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
}

/** `GET /api/docs/:id` as the client reads it. */
export type DocAnswer =
  | { kind: 'open'; role: Role; doc: AccessibleDoc }
  /** Missing, trashed or not the caller's: the API cannot tell them apart, and neither does the page. */
  | { kind: 'denied' }
  | { kind: 'signed-out' }
  /** The server refuses this bundle (426 client-outdated): asking again cannot help, only a reload can. */
  | { kind: 'outdated' }
  /** A transient failure: ask again, never conclude anything (R10). */
  | { kind: 'unavailable' };

const roles = new Map<string, Role>();
const listeners = new Set<() => void>();
const asking = new Map<string, Promise<DocAnswer>>();

/** Every read of a role takes a ticket as it starts; each doc keeps the newest ticket that answered or superseded it. */
let tickets = 0;
const settled = new Map<string, number>();

/**
 * Starts a read of the caller's roles. The remember it returns applies a doc's role unless a read started later has
 * answered for that doc, or access changed since this one started (T9.12): a slow answer never undoes a newer one, as a
 * raise's answer arriving after the lowering that followed it. It returns whether the role applied.
 */
export function startRoleRead(): (docId: string, role: unknown) => boolean {
  const ticket = ++tickets;
  return (docId, role) => {
    if (role === undefined || ticket < (settled.get(docId) ?? 0)) return false;
    settled.set(docId, ticket);
    applyRole(docId, role);
    return true;
  };
}

/** Access to `docId` may have changed: answers to reads already under way no longer apply; ask again. */
export function supersedeRoleReads(docId: string): void {
  settled.set(docId, ++tickets);
}

export function rememberRole(docId: string, role: unknown): void {
  startRoleRead()(docId, role);
}

function applyRole(docId: string, role: unknown): void {
  if (roles.get(docId) === role) return;
  // A role this client does not know forgets the one it held: an unknown role gets no actions (A§8).
  if (!isRole(role)) {
    if (!roles.delete(docId)) return;
  } else roles.set(docId, role);
  for (const listener of listeners) listener();
}

export const knownRole = (docId: string): Role | null => roles.get(docId) ?? null;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const shareParam = (): string | null => (typeof window === 'undefined' ? null : appShareToken());

/** One read of the doc and the caller's role; concurrent asks for one doc share it. */
export function askDocAccess(docId: string, fetcher: typeof fetch = (input, init) => fetch(input, init)): Promise<DocAnswer> {
  let pending = asking.get(docId);
  if (!pending) {
    pending = readDocAccess(docId, fetcher).finally(() => asking.delete(docId));
    asking.set(docId, pending);
  }
  return pending;
}

type OpenAnswer = Extract<DocAnswer, { kind: 'open' }>;

/** The route gate's open answer for the note this document loaded on, until moss's boot takes it (T9.54). */
let gateAnswer: { docId: string; answer: OpenAnswer } | null = null;

/** The route gate's ask (routes/d.$docId.tsx): an open answer is kept for moss's boot, which starts right behind it. */
export async function askDocAccessAtGate(docId: string): Promise<DocAnswer> {
  const answer = await askDocAccess(docId);
  gateAnswer = answer.kind === 'open' ? { docId, answer } : null;
  return answer;
}

/** The gate's open answer for `docId`, once: the server's answer of this document load and never an older one. */
export function takeGateAnswer(docId: string): OpenAnswer | null {
  const kept = gateAnswer?.docId === docId ? gateAnswer.answer : null;
  gateAnswer = null;
  return kept;
}

const ACCESS_TIMEOUT_MS = 10_000;

/** Held while the page leaves and asked again if it stays, so a reload never cuts it off (leave.ts). */
async function readDocAccess(docId: string, fetcher: typeof fetch): Promise<DocAnswer> {
  const share = shareParam();
  const remember = startRoleRead();
  try {
    return await heldRead((signal) => fetcher(`/api/docs/${encodeURIComponent(docId)}`, {
      credentials: 'same-origin',
      headers: { accept: 'application/json', ...(share ? { 'x-moss-share': share } : {}) },
      signal,
    }), async (response): Promise<DocAnswer> => {
      if (response.status === 404) return { kind: 'denied' };
      if (response.status === 401) return { kind: 'signed-out' };
      if (await refusedAsOutdated(response)) {
        reportOutdated();
        return { kind: 'outdated' };
      }
      if (!response.ok) return { kind: 'unavailable' };
      const body = (await response.json()) as { role?: unknown; doc?: AccessibleDoc };
      if (!isRole(body.role) || !body.doc) return { kind: 'unavailable' };
      remember(docId, body.role);
      return { kind: 'open', role: body.role, doc: body.doc };
    }, { timeoutMs: ACCESS_TIMEOUT_MS });
  } catch {
    return { kind: 'unavailable' };
  }
}

/** `GET /api/folders/:id` for the folder landing (A§4.2): whether the caller, or the link it holds, opens the folder. */
export async function askFolderAccess(folderId: string, fetcher: typeof fetch = (input, init) => fetch(input, init)): Promise<{ kind: 'open' | 'denied' | 'signed-out' | 'outdated' | 'unavailable' }> {
  const share = shareParam();
  try {
    return await heldRead((signal) => fetcher(`/api/folders/${encodeURIComponent(folderId)}`, {
      credentials: 'same-origin',
      headers: { accept: 'application/json', ...(share ? { 'x-moss-share': share } : {}) },
      signal,
    }), async (response) => {
      if (response.status === 404) return { kind: 'denied' as const };
      if (response.status === 401) return { kind: 'signed-out' as const };
      if (await refusedAsOutdated(response)) {
        reportOutdated();
        return { kind: 'outdated' as const };
      }
      return { kind: response.ok ? 'open' as const : 'unavailable' as const };
    }, { timeoutMs: ACCESS_TIMEOUT_MS });
  } catch {
    return { kind: 'unavailable' };
  }
}

/** Waits between failed asks: 1 s, 2 s, 4 s, 8 s, then every 15 s. */
const RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

/** The role this tab knows on the doc, as React state, without asking the server; null while it is unknown. */
export function useKnownRole(docId: string | null): Role | null {
  return useSyncExternalStore(subscribe, () => (docId ? knownRole(docId) : null), () => null);
}

/** The caller's role on the doc, asking the server when the tab does not know it yet; null until it is known. */
export function useDocRole(docId: string | null): Role | null {
  const role = useKnownRole(docId);
  useEffect(() => {
    if (!docId || knownRole(docId)) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async (attempt: number) => {
      const answer = await askDocAccess(docId);
      if (stopped || answer.kind !== 'unavailable') return;
      timer = setTimeout(() => void ask(attempt + 1), RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]);
    };
    void ask(0);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [docId]);
  return role;
}

export { RETRY_MS as ACCESS_RETRY_MS };
