// This tab's experiment switches (packages/protocol/src/experiments.ts): one set per person, read from the server, the
// same in every app they sign in to. Off until the server says on; the server's last answer is kept per person on this
// device so a reload lays a page out the way it was, and its next answer always replaces it. A change shows at once and
// is sent one at a time, after the ones before it, each for the person who made it and within a time limit; a change
// that fails reads the switches again. A switch another tab or app changed arrives over the workspace channel, and a
// reconnect reads them again; reads asked for while one is on its way become one more after it. A build with no
// experiment reads and stores nothing.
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
  /** How long a change may take before it counts as failed, so one that hangs never holds back the next. */
  writeTimeoutMs?: number;
}

export interface ExperimentsState {
  /** Switches set on, by id; anything absent is off. */
  on: Readonly<Record<string, boolean>>;
  /** The person they are for; null when no one is signed in. */
  user: string | null;
}

const CACHE_KEY = (user: string) => `moss-multi:experiments:${user}`;
export const SET_FAILED = 'Couldn’t change that experiment. Check your connection and try again.';
const EMPTY: ExperimentsState = { on: {}, user: null };
const WRITE_TIMEOUT_MS = 15_000;

/** The server's switches, only from an answer that has them: a body of any other shape says nothing. */
const switchesIn = (body: unknown): Record<string, boolean> | null => {
  const value = (body as { experiments?: unknown } | null)?.experiments;
  return value && typeof value === 'object' && !Array.isArray(value) ? parseExperiments(value) : null;
};

export function createExperiments({ fetch: fetcher, user, storage, registry = EXPERIMENTS, writeTimeoutMs = WRITE_TIMEOUT_MS }: ExperimentsDeps) {
  const known = new Set(registry.map((entry) => entry.id));
  const none = known.size === 0;
  let state: ExperimentsState = EMPTY;
  let owner: string | null = null;
  let generation = 0;
  /** What the server last said, and the changes not yet answered, in the order made. */
  let confirmed: Record<string, boolean> = {};
  let pending: { id: string; on: boolean }[] = [];
  /** The changes are sent one at a time: each after the one before it has its answer. */
  let queue: Promise<unknown> = Promise.resolve();
  const listeners = new Set<() => void>();
  const show = () => {
    const on = { ...confirmed };
    for (const change of pending) on[change.id] = change.on;
    state = { on, user: owner };
    for (const listener of listeners) listener();
  };
  /** The server's answer: kept on this device, and shown with the changes still on their way. */
  const confirm = (on: Record<string, boolean>) => {
    confirmed = on;
    if (owner && !none) {
      try { storage?.setItem(CACHE_KEY(owner), JSON.stringify(on)); } catch { /* a full or refused storage keeps the tab's copy */ }
    }
    show();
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
    confirmed = id && !none ? cached(id) : {};
    pending = [];
    show();
    return id !== null;
  };

  async function read(): Promise<void> {
    if (!adopt()) return;
    // After every change on its way: a read before its answer would bring the old switches back.
    for (let waited = queue; ; waited = queue) {
      await waited.catch(() => undefined);
      if (waited === queue) break;
    }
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
          const on = switchesIn(await response.json());
          if (!on) throw new Error('not the switches');
          return on;
        },
      );
      if (mine === generation) confirm(body);
    } catch {
      // Keeps what it showed; the next push or reconnect reads again.
    }
  }

  let reading: Promise<void> | null = null;
  let again: Promise<void> | null = null;
  function refresh(): Promise<void> {
    if (none) return Promise.resolve();
    adopt();
    if (!reading) {
      reading = read().finally(() => { reading = null; });
      return reading;
    }
    // Asked for while one is on its way: one more read after it answers them all.
    again ??= reading.then(() => {
      again = null;
      return refresh();
    });
    return again;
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
    /** Shows the change at once and keeps it once the server has it; a refusal puts the switch back as the server has it. */
    set(id: string, on: boolean): Promise<{ ok: true } | { ok: false; message: string }> {
      if (!adopt()) return Promise.resolve({ ok: false, message: SET_FAILED });
      const who = owner;
      // A read already on its way may predate this change: it is ignored, and this change's answer replaces it.
      generation += 1;
      const change = { id, on };
      pending.push(change);
      show();
      const send = async (): Promise<{ ok: true } | { ok: false; message: string }> => {
        // Someone else signed in while it waited: it is never sent as theirs.
        adopt();
        if (owner !== who) return { ok: false, message: SET_FAILED };
        let message = SET_FAILED;
        let answer: Record<string, boolean> | null = null;
        const timer = new AbortController();
        const timeout = setTimeout(() => timer.abort(), writeTimeoutMs);
        try {
          const response = await fetcher(`/api/experiments/${encodeURIComponent(id)}`, {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ on }),
            signal: timer.signal,
          });
          const body = (await response.json().catch(() => null)) as { experiments?: unknown; message?: string } | null;
          if (response.ok) answer = switchesIn(body);
          else if (typeof body?.message === 'string' && body.message) message = body.message;
        } catch {
          // Unreachable or too slow: the sentence above.
        } finally {
          clearTimeout(timeout);
        }
        // Someone else signed in meanwhile: their switches are not this answer's.
        if (owner !== who) return answer ? { ok: true } : { ok: false, message };
        pending = pending.filter((other) => other !== change);
        if (answer) confirm(answer);
        else {
          show();
          // The server may hold the change or not: what it has is read again, after the changes still on their way.
          void refresh();
        }
        return answer ? { ok: true } : { ok: false, message };
      };
      const result = queue.then(send, send);
      queue = result;
      return result;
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
