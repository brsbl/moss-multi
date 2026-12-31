// When a deleted block's insides can go (T9.57). The keep rule needs a deleted block's skeleton while some window
// could still type into it: words typed there unseen must find their block. That is causal stability (Shapiro,
// Preguiça, Baquero, Zawirski, "A comprehensive study of CRDTs", INRIA RR-7506, 2011, §4.1): a tombstone may be
// discarded once every update concurrent with the delete has been delivered, which needs the set of replicas known
// and each one reporting how far it has got. Notion keeps deleted characters as tombstones for the same reason
// ("there may be in-flight or offline operations that depend on the IDs of the deleted characters").
//
// Here the replicas are the note's editor windows. The server marks its position in the note's stream of writes
// ({t:'mark', n}, n the newest stored row); a window answers {t:'seen', n} once it has applied everything before the
// mark and sent everything it typed before applying it (the doc socket is ordered, so its writes precede its answer).
// A block that dies while another editor window could still type is kept, with the position it died at, until every
// such window has answered past it; then it is collected exactly as published Yjs would have. A window that never
// comes back is given up after KEEP_CUTOFF_MS, the cutoff a vanished device needs (Cassandra's gc_grace_seconds,
// 10 days by default; Figma keeps offline changes up to 30 days): words it sends later for a collected block are
// refused out loud and offered back, never lost silently. The deleter's own window also holds its blocks, until the
// server has told it ({t:'release'}) that no one else can type into them and it has answered: until then its undo puts
// a block's insides back into the block itself, so words a co-editor typed there stand in one line; after, its undo
// puts a copy back, as published Yjs does. A delete with no window open (a server write) is collected at once.
import * as Y from 'yjs';
import { collectHomes, isSkeleton, skeletonsOf } from '../keep-rule.ts';

/** A window gone without a clean close is waited for this long, then given up (T9.57; Figma's 30 days). */
export const KEEP_CUTOFF_MS = 30 * 24 * 60 * 60 * 1000;
/** Under the size limit, skeletons younger than this are never taken back early: the measured redelivery after an
 * outage is under 9 s and the measured server restarts about 35 s (docs/ARCHITECTURE.md §5.1). */
export const TAKE_BACK_FLOOR_MS = 5 * 60 * 1000;

/** The most windows a note waits for once they dropped; past it the oldest dropped one is given up first. */
export const KEPT_WINDOWS_MAX = 64;

/** A window id as the client sends it on the doc socket's URL. */
export const WINDOW_PARAM = 'window';
/** The id of the window this one replaces after a refusal: its unsent text was handed back, so it is gone. */
export const RETIRES_PARAM = 'retires';
export const isWindowId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value);

type WindowRow = {
  id: string;
  principal: string;
  seen: number;
  /** The newest release this window answered (releases are numbered apart from marks). */
  rseen: number;
  open: number;
  dropped_at: number | null;
};

type SkeletonRow = {
  client: number;
  clock: number;
  died: number;
  at: number;
  window: string | null;
  /** The number of the release sent to its deleter's window, or null before one. */
  released: number | null;
  /** 1 once a take-back under the limit asked its open deleter's window to let it go. */
  asked: number;
};

const key = (id: Y.ID) => `${id.client}:${id.clock}`;

export class KeepRoom {
  readonly #sql: SqlStorage;
  /** Bumped on every write to the tables, so a take-back that found nothing to take can be skipped until one. */
  #version = 0;
  /** The last take-back that freed nothing: at which version, and until when that holds. */
  #idle: { version: number; until: number } | null = null;

  constructor(sql: SqlStorage, private readonly doc: Y.Doc) {
    this.#sql = sql;
    sql.exec('CREATE TABLE IF NOT EXISTS keep_windows (id TEXT PRIMARY KEY, principal TEXT NOT NULL, seen INTEGER NOT NULL, rseen INTEGER NOT NULL DEFAULT 0, open INTEGER NOT NULL, dropped_at INTEGER)');
    sql.exec('CREATE TABLE IF NOT EXISTS keep_skeletons (client INTEGER NOT NULL, clock INTEGER NOT NULL, died INTEGER NOT NULL, at INTEGER NOT NULL, window TEXT, released INTEGER, asked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (client, clock))');
  }

  #change(query: string, ...bindings: (string | number | null)[]): void {
    this.#version += 1;
    this.#sql.exec(query, ...bindings);
  }

  #windows(): WindowRow[] {
    return this.#sql.exec<WindowRow>('SELECT id, principal, seen, rseen, open, dropped_at FROM keep_windows').toArray();
  }

  #skeletons(): SkeletonRow[] {
    return this.#sql.exec<SkeletonRow>('SELECT client, clock, died, at, window, released, asked FROM keep_skeletons ORDER BY at').toArray();
  }

  /** The structs inside listed blocks, which published Yjs would have collected; recounted after any change. */
  #held: number | null = null;

  /**
   * What the listed blocks hold that published Yjs would not: the note's limits leave it out, so a write is admitted
   * exactly where the earlier build would admit it (an undo that puts a block back included).
   */
  heldStructs(): number {
    if (this.#held === null) {
      let held = 0;
      const homes = new Set<Y.Item>();
      for (const row of this.#skeletons()) {
        const home = this.#home(row);
        if (home) homes.add(home);
      }
      for (const home of homes) {
        // A block inside another listed block is counted with it.
        if (insideAny(home, homes)) continue;
        // Everything inside: m9 turns it into GC structs that merge with their neighbours, often into none of their own
        // (612 structs to 252 for 120 removed lines in the near-limit undo tests), so a kept block counts as nothing.
        held += structsUnder(home) + 1;
      }
      this.#held = held;
    }
    return this.#held;
  }

  get skeletonCount(): number {
    return Number(this.#sql.exec<{ n: number }>('SELECT count(*) AS n FROM keep_skeletons').one().n);
  }

  /**
   * After a load: the windows still connected are those with a socket now (a hibernation wake keeps them); any other
   * window marked open went with the restart and is dropped as of now. Every dead block the list does not hold is
   * collected (the load retains them all), so a note reads and stores as published Yjs would have it.
   */
  loaded(openWindows: ReadonlySet<string>, now: number): void {
    for (const row of this.#windows()) {
      if (row.open && !openWindows.has(row.id)) this.#change('UPDATE keep_windows SET open = 0, dropped_at = ? WHERE id = ?', now, row.id);
    }
    this.#capDropped();
    const listed = new Set(this.#skeletons().map((row) => `${row.client}:${row.clock}`));
    const loose = skeletonsOf(this.doc).filter((home) => !listed.has(key(home.id)));
    collectHomes(this.doc, loose);
    // A listed block that is no longer dead (revived) or no longer held leaves the list.
    for (const row of this.#skeletons()) {
      const home = this.#home(row);
      if (!home) {
        this.#held = null;
        this.#change('DELETE FROM keep_skeletons WHERE client = ? AND clock = ?', row.client, row.clock);
      }
    }
  }

  #home(row: { client: number; clock: number }): Y.Item | null {
    const id = Y.createID(row.client, row.clock);
    if (Y.getState(this.doc.store, id.client) <= id.clock) return null;
    const struct = Y.getItem(this.doc.store, id);
    return isSkeleton(struct) && struct.id.clock === row.clock ? struct : null;
  }

  /**
   * An editor window's socket opened. A window the server does not know holds nothing older than now (its doc is
   * fresh), so it starts at `position`; a known one keeps what it last answered. `retires` names a window this one
   * replaces, whose unsent text was handed back: it is gone.
   */
  opened(window: string, principal: string, position: number, retires: string | null): void {
    if (retires && retires !== window) this.#change('DELETE FROM keep_windows WHERE id = ? AND principal = ?', retires, principal);
    this.#change(
      // Window ids are the client's: one another principal holds stays theirs.
      'INSERT INTO keep_windows (id, principal, seen, open, dropped_at) VALUES (?, ?, ?, 1, NULL) ON CONFLICT(id) DO UPDATE SET open = 1, dropped_at = NULL WHERE keep_windows.principal = excluded.principal',
      window,
      principal,
      position,
    );
  }

  /**
   * A window's last socket closed. Only the client's own clean close (1000) ends it: it closes so only once the server
   * has acked everything it holds (A§10.1). Any other close may come back with words, the browser's own as the page
   * goes (1001) too: a page closed with no lifecycle event, or before it could send, leaves its edits on the device.
   */
  closed(window: string, principal: string, code: number, now: number): void {
    if (code === 1000) this.#change('DELETE FROM keep_windows WHERE id = ? AND principal = ?', window, principal);
    else this.#change('UPDATE keep_windows SET open = 0, dropped_at = ? WHERE id = ? AND principal = ?', now, window, principal);
    this.#capDropped();
  }

  /** At most KEPT_WINDOWS_MAX dropped windows are waited for: the oldest dropped goes first, as at the cutoff. */
  #capDropped(): void {
    this.#change(
      'DELETE FROM keep_windows WHERE id IN (SELECT id FROM keep_windows WHERE open = 0 ORDER BY dropped_at ASC, id ASC LIMIT max(0, (SELECT count(*) FROM keep_windows WHERE open = 0) - ?))',
      KEPT_WINDOWS_MAX,
    );
  }

  /**
   * The window's answer to a mark: it has applied everything before `n` and sent everything it typed before that. `r`,
   * when given, is the release it answers too: a mark's answer never stands for a release's. Only the window's own
   * principal answers for it; true only when the answer says something new.
   */
  seen(window: string, principal: string, n: number, newest: number, r: number | null = null): boolean {
    if (!Number.isSafeInteger(n) || n < 0 || n > newest) return false;
    if (r !== null && (!Number.isSafeInteger(r) || r < 0 || r > this.#lastRelease())) return false;
    const row = this.#sql.exec<{ seen: number; rseen: number }>('SELECT seen, rseen FROM keep_windows WHERE id = ? AND principal = ?', window, principal).toArray()[0];
    if (!row || (n <= Number(row.seen) && (r ?? 0) <= Number(row.rseen))) return false;
    this.#change('UPDATE keep_windows SET seen = max(seen, ?), rseen = max(rseen, ?) WHERE id = ? AND principal = ?', n, r ?? 0, window, principal);
    return true;
  }

  /** The newest release number given out: on the blocks still listed, or answered by a window. */
  #lastRelease(): number {
    const row = this.#sql.exec<{ n: number | null }>('SELECT max(n) AS n FROM (SELECT max(released) AS n FROM keep_skeletons UNION ALL SELECT max(rseen) AS n FROM keep_windows)').toArray()[0];
    return Number(row?.n ?? 0);
  }

  /** Whether any editor window other than `except` could still be typing: open, or dropped and not given up. */
  company(except: string | null, now: number): boolean {
    return this.#windows().some((row) => row.id !== except && (row.open || (row.dropped_at !== null && now - row.dropped_at < KEEP_CUTOFF_MS)));
  }

  /**
   * Blocks that died in one stored write at position `n`. While the deleter's window is open, or another window could
   * still type, they are kept, listed with their position; otherwise collected at once, as today. Returns whether any
   * is kept (a mark is then due).
   */
  died(homes: Y.Item[], n: number, now: number, window: string | null): boolean {
    if (homes.length === 0) return false;
    const own = window !== null && this.#windows().some((row) => row.id === window && row.open);
    if (!own && !this.company(window, now)) {
      collectHomes(this.doc, homes);
      return false;
    }
    this.#held = null;
    for (const home of homes) {
      this.#change(
        'INSERT INTO keep_skeletons (client, clock, died, at, window, released, asked) VALUES (?, ?, ?, ?, ?, NULL, 0) ON CONFLICT(client, clock) DO UPDATE SET died = excluded.died, at = excluded.at, window = excluded.window, released = NULL, asked = 0',
        home.id.client, home.id.clock, n, now, window,
      );
    }
    return true;
  }

  /** A listed block came back (words arrived for it): it leaves the list. */
  revived(home: Y.Item): void {
    this.#held = null;
      this.#change('DELETE FROM keep_skeletons WHERE client = ? AND clock = ?', home.id.client, home.id.clock);
  }

  /**
   * Collects every listed block that every window which could still type into it has confirmed, and gives up
   * windows past the cutoff. Returns how many blocks went.
   */
  collectStable(now: number): number {
    this.#change('DELETE FROM keep_windows WHERE open = 0 AND dropped_at IS NOT NULL AND dropped_at <= ?', now - KEEP_CUTOFF_MS);
    const windows = this.#windows();
    const stable: Y.Item[] = [];
    for (const row of this.#skeletons()) {
      const home = this.#home(row);
      // Every other window has seen it die, and its deleter's window has answered its release (or is gone).
      // A block a take-back asked for waits on its deleter's answer alone.
      const done = !home || windows.every((w) => (w.id === row.window ? row.released !== null && w.rseen >= row.released : row.asked === 1 || w.seen >= row.died));
      if (!done) continue;
      if (home) stable.push(home);
      this.#held = null;
      this.#change('DELETE FROM keep_skeletons WHERE client = ? AND clock = ?', row.client, row.clock);
    }
    return collectHomes(this.doc, stable);
  }

  /**
   * Under the size limit: takes back listed blocks older than the floor, oldest first, `want` structs' worth or all of
   * them. `force` (the hard ceiling): whatever their age, and an open deleter's too. A window that later sends words
   * for one is refused and offered its text back.
   */
  takeBack(now: number, want = Infinity, force = false): number {
    // Nothing changed since a take-back that could take nothing, and no block has come past the floor: none can go.
    if (!force && this.#idle && this.#idle.version === this.#version && now < this.#idle.until) return 0;
    let freed = 0;
    let until = Infinity;
    const homes: Y.Item[] = [];
    const counted = new Map<Y.Item, number>();
    const windows = this.#windows();
    const live = (w: WindowRow) => w.open || (w.dropped_at !== null && now - w.dropped_at < KEEP_CUTOFF_MS);
    // An open deleter's window may be putting the block back in place right now: it is asked to let it go (a release),
    // and the block goes once it answers. The limits leave kept blocks out, so nothing waits on that round trip.
    const open = (row: SkeletonRow) => windows.some((w) => w.id === row.window && w.open);
    const unseen = (row: SkeletonRow) => windows.some((w) => w.id !== row.window && w.seen < row.died && live(w));
    for (const row of this.#skeletons()) {
      if (freed >= want) break;
      if (!force && now - row.at < TAKE_BACK_FLOOR_MS && unseen(row)) {
        until = Math.min(until, Number(row.at) + TAKE_BACK_FLOOR_MS);
        continue;
      }
      if (!force && open(row)) {
        if (!row.asked) this.#change('UPDATE keep_skeletons SET asked = 1 WHERE client = ? AND clock = ?', row.client, row.clock);
        continue;
      }
      const home = this.#home(row);
      this.#held = null;
      this.#change('DELETE FROM keep_skeletons WHERE client = ? AND clock = ?', row.client, row.clock);
      if (!home) continue;
      homes.push(home);
      // Counted once: with the block above it when that goes too.
      if (insideAny(home, counted)) continue;
      for (const [inner, structs] of counted) {
        if (insideAny(inner, new Set([home]))) {
          freed -= structs;
          counted.delete(inner);
        }
      }
      const structs = structsUnder(home);
      counted.set(home, structs);
      freed += structs;
    }
    collectHomes(this.doc, homes);
    // A dropped window stops holding at its cutoff.
    const cutoff = this.nextCutoff();
    if (cutoff !== null) until = Math.min(until, cutoff);
    this.#idle = freed === 0 && homes.length === 0 ? { version: this.#version, until } : null;
    return freed;
  }

  /**
   * The blocks no window but their deleter's can still type into, by that window, while it is open: a release is due
   * to it (sent again on each mark round until answered) under one new release number, returned as `r`.
   */
  releasable(): { r: number; due: Map<string, [number, number][]> } {
    const windows = this.#windows();
    const r = this.#lastRelease() + 1;
    const byId = new Map(windows.map((w) => [w.id, w]));
    const due = new Map<string, [number, number][]>();
    // Only the blocks whose deleter's window is open and has not answered their release, not every block held.
    const candidates = this.#sql.exec<SkeletonRow>(
      'SELECT s.client, s.clock, s.died, s.at, s.window, s.released, s.asked FROM keep_skeletons s JOIN keep_windows w ON w.id = s.window WHERE w.open = 1 AND (s.released IS NULL OR w.rseen < s.released) ORDER BY s.at',
    ).toArray();
    for (const row of candidates) {
      const deleter = row.window === null ? undefined : byId.get(row.window);
      if (!deleter?.open || (row.released !== null && deleter.rseen >= row.released)) continue;
      if (!row.asked && !windows.every((w) => w.id === row.window || w.seen >= row.died)) continue;
      if (!this.#home(row)) continue;
      this.#change('UPDATE keep_skeletons SET released = ? WHERE client = ? AND clock = ?', r, row.client, row.clock);
      const homes = due.get(deleter.id) ?? [];
      homes.push([Number(row.client), Number(row.clock)]);
      due.set(deleter.id, homes);
    }
    return { r, due };
  }

  /** When the next window is given up, so the alarm can run collectStable then; null when none waits. */
  nextCutoff(): number | null {
    // Due whether or not a block is held now: a dropped window's row goes at its cutoff either way.
    const row = this.#sql.exec<{ at: number | null }>('SELECT min(dropped_at) AS at FROM keep_windows WHERE open = 0 AND dropped_at IS NOT NULL').toArray()[0];
    return row?.at == null ? null : Number(row.at) + KEEP_CUTOFF_MS;
  }

  /** The windows that have not answered past the newest listed death another window caused: a mark to them is due. */
  behind(): Set<string> {
    const deaths = this.#sql.exec<{ died: number; window: string | null }>('SELECT died, window FROM keep_skeletons').toArray();
    const out = new Set<string>();
    for (const w of this.#windows()) {
      if (!w.open) continue;
      let newest = 0;
      for (const row of deaths) if (row.window !== w.id && row.died > newest) newest = Number(row.died);
      if (w.seen < newest) out.add(w.id);
    }
    return out;
  }
}

/** Whether a block of `homes` stands above `home`. */
function insideAny(home: Y.Item, homes: { has(item: Y.Item): boolean }): boolean {
  for (let at = (home.parent as Y.AbstractType<unknown>)._item; at; at = (at.parent as Y.AbstractType<unknown>)._item) {
    if (homes.has(at)) return true;
  }
  return false;
}

/** The structs a dead block's collection frees, about: the block's insides less the GC struct they merge into. */
function structsUnder(home: Y.Item): number {
  let count = 0;
  const walk = (type: Y.AbstractType<unknown>) => {
    for (let child = type._start; child; child = child.right) {
      count += 1;
      if (child.content instanceof Y.ContentType) walk(child.content.type as Y.AbstractType<unknown>);
    }
    for (const entry of type._map.values()) for (let at: Y.Item | null = entry; at; at = at.left) count += 1;
  };
  if (home.content instanceof Y.ContentType) walk(home.content.type as Y.AbstractType<unknown>);
  return Math.max(0, count - 1);
}
