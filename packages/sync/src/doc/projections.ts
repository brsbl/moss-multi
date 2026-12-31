// The DocDO's D1 projections (A§5.1; R3): Y.Text('title') projects docs.title and docs.filename, principal
// edits touch docs.updated_at, and comment changes docs.comments_at. The DO is their only writer. An empty title never projects, so clearing a title and
// typing it again cannot churn the filename. Writes run one at a time on one chain, in order. A failed title write
// retries with backoff, coalesced to the latest title, and a wake reconciles a title D1 may still lack.
import { filenameFor, slug } from '@moss-multi/core/filenames';

/** Where the projections land: D1 in the Worker, a fake in the harness. */
export interface ProjectionTarget {
  /** `docs.title` and `docs.filename`. */
  title(docId: string, title: string): Promise<void>;
  /** `docs.updated_at`. */
  touch(docId: string, at: number): Promise<void>;
  /** `docs.comments_at`. */
  commented(docId: string, at: number): Promise<void>;
}

export const TITLE_PROJECTION_MS = 750;
/** How often an edit stream touches updated_at, which tells every reader of the workspace the note changed. */
export const TOUCH_INTERVAL_MS = 1_000;
/** A failed title write retries after this, doubling up to TITLE_RETRY_MAX_MS. */
export const TITLE_RETRY_MS = 1_000;
export const TITLE_RETRY_MAX_MS = 60_000;

export class Projections {
  #chain: Promise<void> = Promise.resolve();
  #title: string | null = null;
  #titleTimer: ReturnType<typeof setTimeout> | null = null;
  #projected: string | null;
  /** The last title write's failure (the empty name's too) until one lands; a touch never clears it. */
  #titleError: unknown = null;
  #retryMs = TITLE_RETRY_MS;
  #touchedAt = Number.NEGATIVE_INFINITY;
  /** When the last edit that touched came in; the trailing touch stamps it. */
  #editedAt = 0;
  #touchTimer: ReturnType<typeof setTimeout> | null = null;
  /** A stamp waiting behind the write in flight: later touches raise it rather than queue their own. */
  #waiting: number | null = null;
  /** The same for comments_at. */
  #commentWaiting: number | null = null;

  /** `projected`: the title D1 last took, as the DO recorded it; `onProjected` records each one that lands. */
  constructor(
    private readonly docId: string,
    private readonly target: ProjectionTarget,
    projected: string | null = null,
    private readonly onProjected: (title: string) => void = () => undefined,
  ) {
    this.#projected = projected;
  }

  /** The title changed: its trimmed text projects within 750 ms, coalesced with later changes. */
  title(text: string): void {
    const value = text.trim();
    this.#title = value;
    if (!value) return;
    this.#titleTimer ??= setTimeout(() => this.#flushTitle(), TITLE_PROJECTION_MS);
  }

  /** On wake: a title D1 may lack (its write failed before an eviction) projects again. */
  reconcile(text: string): void {
    const value = text.trim();
    if (value && value !== this.#projected) this.title(value);
  }

  /** A principal edited the doc: updated_at now, then at most every second, with a trailing touch that stamps the last edit. */
  touch(): void {
    const now = Date.now();
    this.#editedAt = now;
    if (now - this.#touchedAt >= TOUCH_INTERVAL_MS) {
      // An overdue trailing timer is this touch.
      if (this.#touchTimer !== null) clearTimeout(this.#touchTimer);
      this.#touchTimer = null;
      this.#touchedAt = now;
      this.#stamp(now);
      return;
    }
    this.#touchTimer ??= setTimeout(() => this.#trail(), TOUCH_INTERVAL_MS - (now - this.#touchedAt));
  }

  /** A comment changed: comments_at now, on the chain, never updated_at; a change while one waits raises that one. */
  commented(): void {
    const at = Date.now();
    if (this.#commentWaiting !== null) {
      this.#commentWaiting = Math.max(this.#commentWaiting, at);
      return;
    }
    this.#commentWaiting = at;
    this.#run(() => {
      const stamp = this.#commentWaiting!;
      this.#commentWaiting = null;
      return this.target.commented(this.docId, stamp);
    });
  }

  /** Someone left the note (closed it, switched away, hid the app): a trailing touch still due lands now. */
  settle(): void {
    if (this.#touchTimer !== null) this.#trail();
  }

  #trail(): void {
    if (this.#touchTimer !== null) clearTimeout(this.#touchTimer);
    this.#touchTimer = null;
    // The trailing write carries the last edit's time, not the time it runs.
    this.#touchedAt = Date.now();
    this.#stamp(this.#editedAt);
  }

  /** One stamp on the chain; while one waits there, it takes the later time instead. */
  #stamp(at: number): void {
    if (this.#waiting !== null) {
      this.#waiting = Math.max(this.#waiting, at);
      return;
    }
    this.#waiting = at;
    this.#run(() => {
      const stamp = this.#waiting!;
      this.#waiting = null;
      return this.target.touch(this.docId, stamp);
    });
  }

  /** Runs anything pending now, and resolves once every write so far has landed; throws when the title's failed. */
  async flush(): Promise<void> {
    if (this.#titleTimer) this.#flushTitle();
    await this.#chain;
    if (this.#titleError) throw this.#titleError;
  }

  #flushTitle(): void {
    if (this.#titleTimer) clearTimeout(this.#titleTimer);
    this.#titleTimer = null;
    this.#run(async () => {
      const value = this.#title;
      if (!value || value === this.#projected) {
        this.#titleError = null;
        return;
      }
      try {
        await this.target.title(this.docId, value);
      } catch (error) {
        this.#titleError = error;
        // The retry projects whatever the title is by then.
        this.#titleTimer ??= setTimeout(() => this.#flushTitle(), this.#retryMs);
        this.#retryMs = Math.min(this.#retryMs * 2, TITLE_RETRY_MAX_MS);
        throw error;
      }
      this.#projected = value;
      this.#titleError = null;
      this.#retryMs = TITLE_RETRY_MS;
      this.onProjected(value);
    });
  }

  /**
   * Initial empty name: reserve its filename without authoring placeholder text. On the chain, so a title projected
   * after it lands after it; skipped once the doc has a title.
   */
  initializeEmpty(): void {
    this.#run(async () => {
      if (this.#title) return;
      try {
        await this.target.title(this.docId, '');
      } catch (error) {
        this.#titleError = error;
        throw error;
      }
      this.#titleError = null;
    });
  }

  #run(write: () => Promise<void>): void {
    this.#chain = this.#chain.then(write).catch((error: unknown) => {
      console.error(`projection for ${this.docId} failed`, error);
    });
  }
}

/** Live docs in a folder are named uniquely by a partial index, so a racing writer can take a name first. */
const FILENAME_ATTEMPTS = 5;

/** The projections as D1 writes. */
export function d1Projections(db: D1Database, publish: (docId: string, touch?: true) => Promise<void> = async () => undefined): ProjectionTarget {
  const notify = async (docId: string, touch?: true) => {
    // A notification failure must not turn a committed write into a failed mutation.
    try { await publish(docId, touch); }
    catch (error) { console.error(`workspace notification for ${docId} failed`, error); }
  };
  return {
    async title(docId, title) {
      for (let attempt = 1; ; attempt += 1) {
        const taken = await db
          .prepare(
            'SELECT d.filename AS filename FROM docs d JOIN docs self ON self.id = ?1 ' +
              'WHERE d.folder_id = self.folder_id AND d.deleted_at IS NULL AND d.id <> ?1',
          )
          .bind(docId)
          .all<{ filename: string }>();
        const self = await db.prepare('SELECT title, filename FROM docs WHERE id = ?').bind(docId).first<{ title: string; filename: string }>();
        const occupied = new Set(taken.results.map((row) => row.filename));
        const keep = self && self.title.trim() !== '' && slug(self.title) === slug(title) && !self.filename.startsWith('pending-') && !occupied.has(self.filename);
        const filename = keep ? self.filename : filenameFor(title, occupied);
        try {
          await db.prepare('UPDATE docs SET title = ?, filename = ? WHERE id = ?').bind(title, filename, docId).run();
          await notify(docId);
          return;
        } catch (error) {
          const unique = /UNIQUE/i.test(`${error} ${(error as { cause?: unknown }).cause ?? ''}`);
          if (!unique || attempt >= FILENAME_ATTEMPTS) throw error;
        }
      }
    },
    async touch(docId, at) {
      await db.prepare('UPDATE docs SET updated_at = MAX(updated_at, ?) WHERE id = ?').bind(at, docId).run();
      // Only its time changed: readers refresh the listing, not the bell or backlinks.
      await notify(docId, true);
    },
    async commented(docId, at) {
      // Read by the changed-since listing only; the bell has its own notice.
      await db.prepare('UPDATE docs SET comments_at = MAX(COALESCE(comments_at, 0), ?) WHERE id = ?').bind(at, docId).run();
    },
  };
}
