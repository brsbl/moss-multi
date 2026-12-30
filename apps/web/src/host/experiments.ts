// This tab's experiment switches (packages/protocol/src/experiments.ts): one set per person, read from the server, the
// same in every app they sign in to. Off until the server says on; the last answer is kept per person on this device
// so a reload lays a page out the way it was, and the server's answer always replaces it. A switch another tab or app
// changed arrives over the workspace channel, and a reconnect reads them again.
// Only entry points and special presentation call experimentOn or useExperiment, never storage or sync code.
import { useSyncExternalStore } from 'react';
import { EXPERIMENTS, parseExperiments, type Experiment } from '@moss-multi/protocol/experiments';
import type { WorkspaceEvent } from '@moss-multi/protocol/workspace';
import { auth } from './auth.ts';
import { heldRead } from './leave.ts';

export interface ExperimentsDeps {
  fetch: typeof fetch;
  /** The signed-in person's id, or null. */
  user: () => string | null;
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  registry?: readonly Experiment[];
}

export interface ExperimentsState {
  /** Switches set on, by id; anything absent is off. */
  on: Readonly<Record<string, boolean>>;
}

const CACHE_KEY = (user: string) => `moss-multi:experiments:${user}`;
export const SET_FAILED = 'Couldn’t change that experiment. Check your connection and try again.';
const EMPTY: ExperimentsState = { on: {} };

export function createExperiments({ fetch: fetcher, user, storage, registry = EXPERIMENTS }: ExperimentsDeps) {
  const known = new Set(registry.map((entry) => entry.id));
  let state: ExperimentsState = EMPTY;
  let owner: string | null = null;
  let generation = 0;
  const listeners = new Set<() => void>();
  const publish = (on: Record<string, boolean>) => {
    state = { on };
    if (owner) {
      try { storage?.setItem(CACHE_KEY(owner), JSON.stringify(on)); } catch { /* a full or refused storage keeps the tab's copy */ }
    }
    for (const listener of listeners) listener();
  };
  const cached = (id: string): Record<string, boolean> => {
    try { return parseExperiments(JSON.parse(storage?.getItem(CACHE_KEY(id)) ?? '{}')); } catch { return {}; }
  };
  /** Takes the person now signed in, from this device's last answer, before the server's arrives. */
  const adopt = (): boolean => {
    const id = user();
    if (id === owner) return id !== null;
    owner = id;
    generation += 1;
    state = id ? { on: cached(id) } : EMPTY;
    for (const listener of listeners) listener();
    return id !== null;
  };

  async function refresh(): Promise<void> {
    if (!adopt()) return;
    const mine = ++generation;
    try {
      const body = await heldRead(
        (signal) => {
          if (mine !== generation) return Promise.reject(new Error('superseded'));
          return fetcher('/api/experiments', { credentials: 'same-origin', headers: { accept: 'application/json' }, cache: 'no-store', signal });
        },
        async (response) => {
          if (!response.ok) throw new Error(String(response.status));
          return (await response.json()) as { experiments?: unknown };
        },
      );
      if (mine === generation) publish(parseExperiments(body.experiments));
    } catch {
      // Keeps what it showed; the next push or reconnect reads again.
    }
  }

  return {
    get: (): ExperimentsState => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** On only when this build knows the experiment and the person turned it on. */
    on: (id: string): boolean => known.has(id) && state.on[id] === true,
    refresh,
    /** Shows the change at once and keeps it once the server has it; a refusal puts the switch back. */
    async set(id: string, on: boolean): Promise<{ ok: true } | { ok: false; message: string }> {
      if (!adopt()) return { ok: false, message: SET_FAILED };
      const mine = ++generation;
      const before = state.on;
      publish({ ...before, [id]: on });
      let message = SET_FAILED;
      try {
        const response = await fetcher(`/api/experiments/${encodeURIComponent(id)}`, {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ on }),
        });
        const body = (await response.json().catch(() => null)) as { experiments?: unknown; message?: string } | null;
        if (response.ok) {
          if (mine === generation) publish(parseExperiments(body?.experiments));
          return { ok: true };
        }
        if (typeof body?.message === 'string' && body.message) message = body.message;
      } catch {
        // Unreachable: the sentence above.
      }
      if (mine === generation) publish(before);
      return { ok: false, message };
    },
    /** The workspace channel: another tab or app changed a switch, or the channel reconnected. */
    receive(event: WorkspaceEvent): void {
      if (event.type === 'experiments' || event.type === 'vaults') void refresh();
    },
    /** Sign-out: nothing is on for nobody. */
    clear(): void {
      adopt();
    },
  };
}

export type Experiments = ReturnType<typeof createExperiments>;

const localStorageOrNull = (): Storage | null => {
  try { return typeof window === 'undefined' ? null : window.localStorage; } catch { return null; }
};

export const experiments = createExperiments({
  fetch: (input, init) => fetch(input, init),
  user: () => {
    const state = auth.get();
    return state.status === 'signed-in' ? state.user.id : null;
  },
  storage: localStorageOrNull(),
});

if (typeof window !== 'undefined') {
  let was = auth.get().status;
  void experiments.refresh();
  auth.subscribe((next) => {
    if (next.status !== 'signed-in') experiments.clear();
    else if (was !== 'signed-in') void experiments.refresh();
    was = next.status;
  });
}

/** Whether an experiment is on for the signed-in person, now. */
export const experimentOn = (id: string): boolean => experiments.on(id);

/** experimentOn for React: the component follows the switch as it changes. */
export function useExperiment(id: string): boolean {
  useSyncExternalStore(experiments.subscribe, experiments.get, () => EMPTY);
  return experiments.on(id);
}
