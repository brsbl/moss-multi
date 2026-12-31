// Media for the notes sync: the server takes only so many uploads a minute, so a folder's first sync, which may bring in
// a few hundred pictures, waits out each "too many uploads" for as long as its retry-after says and goes on. A picture
// waiting for the limit is never a failure; only a refusal for another reason is listed. How long the pictures took to
// come in is logged, from the service's start to the last picture in.
import type { Api } from '../api.ts';
import { CliError } from '../errors.ts';

export interface MediaTally {
  /** When the service started. */
  startedAt: number;
  /** Pictures sent and taken. */
  uploaded: number;
  /** When the last one was taken. */
  lastAt: number | null;
  /** Waits for the upload limit, and their total. */
  waits: number;
  waitedMs: number;
}

export interface PatientOptions {
  signal?: AbortSignal;
  /** The wait when a 429 names none. */
  defaultWaitSec?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  /** false: a rate limit is thrown at once, for the caller to hold what needs the picture. */
  patient?: boolean;
  /** Each picture the server took, by the name it was sent under. */
  onUpload?: (name: string) => void;
  /** Each picture whose request failed for a passing reason (no answer, or a server error): tried again later. */
  onPassing?: (name: string) => void;
}

const limited = (error: unknown): error is CliError => error instanceof CliError && error.status === 429;

/** client, with each media request that the server rate-limits tried again after its retry-after, until it is taken or the signal stops it. */
export function patientMedia(client: Api, tally: MediaTally, options: PatientOptions = {}): Api {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? wait;
  async function again<T>(name: string, request: () => Promise<T>): Promise<T> {
    for (;;) {
      if (options.signal?.aborted) throw new CliError(1, 'stopped');
      try {
        return await request();
      } catch (error) {
        if (!(error instanceof CliError) || error.status === undefined || error.status >= 500) options.onPassing?.(name);
        if (!limited(error) || options.patient === false) throw error;
        const ms = Math.max(1, error.retryAfterSec ?? options.defaultWaitSec ?? 60) * 1000;
        tally.waits += 1;
        tally.waitedMs += ms;
        await sleep(ms, options.signal);
      }
    }
  }
  return {
    ...client,
    assetHash: (id, name) => again(name, () => client.assetHash(id, name)),
    asset: (id, name) => again(name, () => client.asset(id, name)),
    uploadAsset: async (id, name, bytes, contentType) => {
      const stored = await again(name, () => client.uploadAsset(id, name, bytes, contentType));
      tally.uploaded += 1;
      tally.lastAt = now();
      options.onUpload?.(name);
      return stored;
    },
  };
}

/** One line for the log: how many pictures came in, when the last did, and the waits for the limit. */
export function tallyLine(tally: MediaTally): string {
  const s = (ms: number) => Math.round(ms / 100) / 10;
  const last = tally.lastAt === null ? '' : ', the last ' + s(tally.lastAt - tally.startedAt) + ' s after the start';
  return 'notes sync: ' + tally.uploaded + ' picture(s) in' + last + '; ' + tally.waits + ' wait(s) for the upload limit, ' + s(tally.waitedMs) + ' s in all';
}

/** A timer, ended early by the signal; it leaves no listener behind either way. */
function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}
