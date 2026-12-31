// When a deleted block's insides can go (T9.57). The keep rule needs a deleted block's skeleton while some window
// could still type into it: words typed there unseen must find their block. That is causal stability (Shapiro,
// Preguiça, Baquero, Zawirski, "A comprehensive study of CRDTs", INRIA RR-7506, 2011, §4.1): a tombstone may be
// discarded once every update concurrent with the delete has been delivered, which needs the set of replicas known
// and each one reporting how far it has got.
//
// Here the replicas are the note's editor windows. The server marks its position in the note's stream of writes
// ({t:'mark', n}, n the newest stored position); a window answers {t:'seen', n} once it has applied everything before
// the mark and sent everything it typed before applying it (the doc socket is ordered, so its writes precede its
// answer). A block that dies while another editor window could still type is kept, with the position it died at,
// until every such window has answered past it; then it is collected exactly as published Yjs would have. A page that
// goes with nothing unsent says goodbye (a clean close), so nothing waits for it; one that drops with something unsent,
// or just vanishes, is waited for KEEP_CUTOFF_MS: words it sends later for a collected block are refused out loud and
// offered back, never lost silently. The deleter's own window also holds its blocks, until the server has told it
// ({t:'release'}) that no one else can type into them and it has answered: until then its undo puts a block's insides
// back into the block itself, so words a co-editor typed there stand in one line; after, its undo puts a copy back, as
// published Yjs does. A delete with no window open (a server write) is collected at once.
//
// The tables are kept in memory too and written through, so a frame reads no rows.
import * as Y from 'yjs';
import { collectHomes, isSkeleton, skeletonsOf } from '../keep-rule.ts';

/** A window gone without a clean close is waited for this long, then given up (T9.57). */
export const KEEP_CUTOFF_MS = 60 * 60 * 1000;

/** The most windows a note waits for once they dropped; past it the oldest dropped one is given up first. */
export const KEPT_WINDOWS_MAX = 64;

/** A window id as the client sends it on the doc socket's URL. */
export const WINDOW_PARAM = 'window';
/** The id of the window this one replaces after a refusal: its unsent text was handed back, so it is gone. */
export const RETIRES_PARAM = 'retires';
export const isWindowId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value);


interface Window {
  id: string;
  principal: string;
  seen: number;
  /** The newest release this window answered (releases are numbered apart from marks). */
  rseen: number;
  open: boolean;
  droppedAt: number | null;
}

interface Held {
  home: Y.Item;
  died: number;
  at: number;
  window: string | null;
  /** The number of the release sent to its deleter's window, or null before one; kept until answered. */
  released: number | null;
  /** The structs its collection frees (its insides), counted when it was listed. */
  structs: number;
}

const key = (id: Y.ID) => id.client + ':' + id.clock;

export class KeepRoom {
  readonly #sql: SqlStorage;
  readonly #windows = new Map<string, Window>();
  readonly #held = new Map<string, Held>();
  #release: number;
  /** What the listed blocks hold, recounted after a change to the list. */
  #heldStructs: number | null = null;

  constructor(sql: SqlStorage, private readonly doc: Y.Doc) {
    this.#sql = sql;
    sql.exec('CREATE TABLE IF NOT EXISTS keep_windows (id TEXT PRIMARY KEY, principal TEXT NOT NULL, seen INTEGER NOT NULL, rseen INTEGER NOT NULL DEFAULT 0, open INTEGER NOT NULL, dropped_at INTEGER)');
    sql.exec('CREATE TABLE IF NOT EXISTS keep_skeletons (client INTEGER NOT NULL, clock INTEGER NOT NULL, died INTEGER NOT NULL, at INTEGER NOT NULL, window TEXT, released INTEGER, PRIMARY KEY (client, clock))');
    // The newest release number given out: saved, so a number is never given out twice.
    sql.exec('CREATE TABLE IF NOT EXISTS keep_release (id INTEGER PRIMARY KEY CHECK (id = 0), n INTEGER NOT NULL)');
    type WindowRow = { id: string; principal: string; seen: number; rseen: number; open: number; dropped_at: number | null };
    for (const row of sql.exec<WindowRow>('SELECT id, principal, seen, rseen, open, dropped_at FROM keep_windows').toArray()) {
      this.#windows.set(row.id, { id: row.id, principal: row.principal, seen: Number(row.seen), rseen: Number(row.rseen), open: !!row.open, droppedAt: row.dropped_at === null ? null : Number(row.dropped_at) });
    }
    type HeldRow = { client: number; clock: number; died: number; at: number; window: string | null; released: number | null };
    for (const row of sql.exec<HeldRow>('SELECT client, clock, died, at, window, released FROM keep_skeletons ORDER BY at').toArray()) {
      const home = this.#home(Number(row.client), Number(row.clock));
      if (!home) {
        this.#sql.exec('DELETE FROM keep_skeletons WHERE client = ? AND clock = ?', row.client, row.clock);
        continue;
      }
      this.#held.set(key(home.id), { home, died: Number(row.died), at: Number(row.at), window: row.window, released: row.released === null ? null : Number(row.released), structs: structsUnder(home) });
    }
    this.#release = Number(sql.exec<{ n: number }>('SELECT n FROM keep_release').toArray()[0]?.n ?? 0);
  }

  #home(client: number, clock: number): Y.Item | null {
    if (Y.getState(this.doc.store, client) <= clock) return null;
    const struct = Y.getItem(this.doc.store, Y.createID(client, clock));
    return isSkeleton(struct) && struct.id.clock === clock ? struct : null;
  }

  /** Still a dead block whose insides the doc holds (a block above it may have been collected or come back). */
  #live(held: Held): boolean {
    return this.#home(held.home.id.client, held.home.id.clock) === held.home && held.home.content instanceof Y.ContentType;
  }

  #unlist(held: Held): void {
    this.#held.delete(key(held.home.id));
    this.#heldStructs = null;
    this.#sql.exec('DELETE FROM keep_skeletons WHERE client = ? AND clock = ?', held.home.id.client, held.home.id.clock);
  }

  #saveWindow(w: Window): void {
    this.#sql.exec(
      'INSERT INTO keep_windows (id, principal, seen, rseen, open, dropped_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET seen = excluded.seen, rseen = excluded.rseen, open = excluded.open, dropped_at = excluded.dropped_at',
      w.id, w.principal, w.seen, w.rseen, w.open ? 1 : 0, w.droppedAt,
    );
  }

  #dropWindow(id: string): void {
    this.#windows.delete(id);
    this.#sql.exec('DELETE FROM keep_windows WHERE id = ?', id);
  }

  /** A window that could still type: open, or dropped and not given up. */
  #couldType(w: Window, now: number): boolean {
    return w.open || (w.droppedAt !== null && now - w.droppedAt < KEEP_CUTOFF_MS);
  }

  /**
   * What the listed blocks hold that published Yjs would not: the note's limits leave it out, so a write is admitted
   * exactly where the earlier build would admit it (an undo that puts a block back included).
   */
  heldStructs(): number {
    if (this.#heldStructs === null) {
      const homes = new Set<Y.Item>();
      for (const held of this.#held.values()) homes.add(held.home);
      let count = 0;
      // A block inside another listed block is counted with it.
      for (const held of this.#held.values()) if (!insideAny(held.home, homes)) count += held.structs + 1;
      this.#heldStructs = count;
    }
    return this.#heldStructs;
  }

  get skeletonCount(): number {
    return this.#held.size;
  }

  /**
   * The structs a frame brings back into the note's count: the listed block (the outermost) that each of its new
   * items goes into, which the count left out, is counted in full once it lives again.
   */
  revivedBy(structs: readonly (Y.Item | Y.GC | Y.Skip)[]): number {
    if (this.#held.size === 0) return 0;
    const store = this.doc.store;
    const found = new Set<Held>();
    for (const struct of structs) {
      if (!(struct instanceof Y.Item) || Y.getState(store, struct.id.client) > struct.id.clock) continue;
      const near = [struct.origin, struct.rightOrigin].find((id) => id && Y.getState(store, id.client) > id.clock);
      let type: Y.AbstractType<unknown> | null = null;
      if (near) {
        const item = Y.getItem(store, near);
        type = item instanceof Y.Item ? (item.parent as Y.AbstractType<unknown>) : null;
      } else if (struct.parent && !(struct.parent instanceof Y.AbstractType) && typeof struct.parent !== 'string') {
        const holder = Y.getState(store, (struct.parent as Y.ID).client) > (struct.parent as Y.ID).clock ? Y.getItem(store, struct.parent as Y.ID) : null;
        type = holder instanceof Y.Item && holder.content instanceof Y.ContentType ? (holder.content.type as Y.AbstractType<unknown>) : null;
      }
      let outer: Held | null = null;
      for (let at = type?._item ?? null; at; at = (at.parent as Y.AbstractType<unknown>)._item) {
        const held = this.#held.get(key(at.id));
        if (held?.home === at) outer = held;
      }
      if (outer) found.add(outer);
    }
    let count = 0;
    for (const held of found) count += held.structs + 1;
    return count;
  }

  /**
   * After a load: the windows still connected are those with a socket now (a hibernation wake keeps them); any other
   * window marked open went with the restart and is dropped as of now. Every dead block the list does not hold is
   * collected (the load retains them all), so a note reads and stores as published Yjs would have it.
   */
  loaded(openWindows: ReadonlySet<string>, now: number): void {
    for (const w of this.#windows.values()) {
      if (!w.open || openWindows.has(w.id)) continue;
      w.open = false;
      w.droppedAt = now;
      this.#saveWindow(w);
    }
    this.#capDropped();
    collectHomes(this.doc, skeletonsOf(this.doc).filter((home) => !this.#held.has(key(home.id))));
    for (const held of [...this.#held.values()]) if (!this.#live(held)) this.#unlist(held);
  }

  /**
   * An editor window's socket opened, once its access was checked. A window the server does not know holds nothing
   * older than now (its doc is fresh, or it said goodbye and holds nothing unsent), so it starts at `position`; a known
   * one keeps what it last answered. `retires` names a window this one replaces, whose unsent text was handed back:
   * it is gone.
   */
  opened(window: string, principal: string, position: number, retires: string | null): void {
    const gone = retires && retires !== window ? this.#windows.get(retires) : undefined;
    if (gone?.principal === principal) this.#dropWindow(gone.id);
    const known = this.#windows.get(window);
    // Window ids are the client's: one another principal holds stays theirs.
    if (known && known.principal !== principal) return;
    const w = known ?? { id: window, principal, seen: position, rseen: 0, open: true, droppedAt: null };
    w.open = true;
    w.droppedAt = null;
    this.#windows.set(window, w);
    this.#saveWindow(w);
  }

  /**
   * A window's last socket closed. Only a clean close (1000) ends it: the client closes so only with nothing unsent
   * (A§10.1), as the page goes too. Any other close may come back with words.
   */
  closed(window: string, principal: string, code: number, now: number): void {
    const w = this.#windows.get(window);
    if (!w || w.principal !== principal) return;
    if (code === 1000) this.#dropWindow(window);
    else {
      w.open = false;
      w.droppedAt = now;
      this.#saveWindow(w);
    }
    this.#capDropped();
  }

  /** At most KEPT_WINDOWS_MAX dropped windows are waited for: the oldest dropped goes first, as at the cutoff. */
  #capDropped(): void {
    const dropped = [...this.#windows.values()].filter((w) => !w.open).sort((a, b) => (a.droppedAt ?? 0) - (b.droppedAt ?? 0) || (a.id < b.id ? -1 : 1));
    for (const w of dropped.slice(0, Math.max(0, dropped.length - KEPT_WINDOWS_MAX))) this.#dropWindow(w.id);
  }

  /**
   * The window's answer to a mark: it has applied everything before `n` and sent everything it typed before that. `r`,
   * when given, is the release it answers too: a mark's answer never stands for a release's. Only the window's own
   * principal answers for it; true only when the answer says something new.
   */
  seen(window: string, principal: string, n: number, newest: number, r: number | null = null): boolean {
    if (!Number.isSafeInteger(n) || n < 0 || n > newest) return false;
    if (r !== null && (!Number.isSafeInteger(r) || r < 0 || r > this.#release)) return false;
    const w = this.#windows.get(window);
    if (!w || w.principal !== principal || (n <= w.seen && (r ?? 0) <= w.rseen)) return false;
    w.seen = Math.max(w.seen, n);
    w.rseen = Math.max(w.rseen, r ?? 0);
    this.#saveWindow(w);
    return true;
  }

  /** Whether any editor window other than `except` could still be typing: open, or dropped and not given up. */
  company(except: string | null, now: number): boolean {
    for (const w of this.#windows.values()) if (w.id !== except && this.#couldType(w, now)) return true;
    return false;
  }

  /**
   * Blocks that died in one stored write at position `n`. While the deleter's window is open, or another window could
   * still type, they are kept, listed with their position; otherwise collected at once, as today. Returns whether any
   * is kept (a mark is then due).
   */
  died(homes: Y.Item[], n: number, now: number, window: string | null): boolean {
    if (homes.length === 0) return false;
    const own = window !== null && !!this.#windows.get(window)?.open;
    if (!own && !this.company(window, now)) {
      collectHomes(this.doc, homes);
      return false;
    }
    this.#heldStructs = null;
    for (const home of homes) {
      this.#held.set(key(home.id), { home, died: n, at: now, window, released: null, structs: structsUnder(home) });
      this.#sql.exec(
        'INSERT INTO keep_skeletons (client, clock, died, at, window, released) VALUES (?, ?, ?, ?, ?, NULL) ON CONFLICT(client, clock) DO UPDATE SET died = excluded.died, at = excluded.at, window = excluded.window, released = NULL',
        home.id.client, home.id.clock, n, now, window,
      );
    }
    return true;
  }

  /** A listed block came back (words arrived for it): it leaves the list. */
  revived(home: Y.Item): void {
    const held = this.#held.get(key(home.id));
    if (held?.home === home) this.#unlist(held);
  }

  /** Collects `held` and takes off the list every block that went with it. */
  #collect(gone: Held[]): number {
    if (gone.length === 0) return 0;
    for (const held of gone) this.#unlist(held);
    const count = collectHomes(this.doc, gone.map((held) => held.home));
    for (const held of [...this.#held.values()]) if (!this.#live(held)) this.#unlist(held);
    return count;
  }

  /**
   * Collects every listed block that every window which could still type into it has confirmed, and gives up
   * windows past the cutoff. Returns how many blocks went.
   */
  collectStable(now: number): number {
    for (const w of [...this.#windows.values()]) if (!w.open && w.droppedAt !== null && w.droppedAt <= now - KEEP_CUTOFF_MS) this.#dropWindow(w.id);
    // The two lowest answers: every window but a block's deleter must be past its death.
    let low: Window | null = null;
    let next = Infinity;
    for (const w of this.#windows.values()) {
      if (!low || w.seen < low.seen) {
        next = low ? low.seen : Infinity;
        low = w;
      } else next = Math.min(next, w.seen);
    }
    const stable: Held[] = [];
    for (const held of this.#held.values()) {
      const deleter = held.window === null ? undefined : this.#windows.get(held.window);
      // Its deleter's window has answered its release (or is gone), and every other window has seen it die.
      if (deleter && (held.released === null || deleter.rseen < held.released)) continue;
      const others = low === null ? Infinity : low.id === held.window ? next : low.seen;
      if (others >= held.died) stable.push(held);
    }
    return this.#collect(stable);
  }

  /**
   * Past the ceiling on what kept blocks hold: takes back the oldest listed blocks, `want` structs' worth, whatever
   * their age or window. A window that later sends words for one is refused and offered its text back.
   */
  takeBack(want: number): number {
    const before = this.heldStructs();
    const gone: Held[] = [];
    let freed = 0;
    // Listed in the order they died (a Map keeps insertion order; a block listed again moves to the end).
    for (const held of [...this.#held.values()].sort((a, b) => a.at - b.at)) {
      if (freed >= want) break;
      gone.push(held);
      freed += held.structs + 1;
    }
    this.#collect(gone);
    return before - this.heldStructs();
  }

  /**
   * The releases due, by deleter's window, while it is open: the blocks no window but their deleter's can still type
   * into. A block keeps the number it was first given until answered; blocks newly due share one new number. Each
   * window is sent every block still unanswered, under the newest number among them.
   */
  releasable(): Map<string, { r: number; homes: [number, number][] }> {
    const due = new Map<string, { r: number; homes: [number, number][] }>();
    let fresh: number | null = null;
    for (const held of this.#held.values()) {
      const deleter = held.window === null ? undefined : this.#windows.get(held.window);
      if (!deleter?.open || (held.released !== null && deleter.rseen >= held.released)) continue;
      if (held.released === null) {
        let others = true;
        for (const w of this.#windows.values()) if (w.id !== deleter.id && w.seen < held.died) others = false;
        if (!others) continue;
        if (fresh === null) {
          fresh = this.#release + 1;
          this.#release = fresh;
          this.#sql.exec('INSERT INTO keep_release (id, n) VALUES (0, ?) ON CONFLICT(id) DO UPDATE SET n = excluded.n', fresh);
        }
        held.released = fresh;
        this.#sql.exec('UPDATE keep_skeletons SET released = ? WHERE client = ? AND clock = ?', fresh, held.home.id.client, held.home.id.clock);
      }
      const entry = due.get(deleter.id) ?? { r: 0, homes: [] };
      entry.r = Math.max(entry.r, held.released);
      entry.homes.push([held.home.id.client, held.home.id.clock]);
      due.set(deleter.id, entry);
    }
    return due;
  }

  /** When the next window is given up, so the alarm can run collectStable then; null when none waits. */
  nextCutoff(): number | null {
    let first: number | null = null;
    for (const w of this.#windows.values()) if (!w.open && w.droppedAt !== null && (first === null || w.droppedAt < first)) first = w.droppedAt;
    return first === null ? null : first + KEEP_CUTOFF_MS;
  }

  /** The open windows that have not answered past the newest listed death another window caused: a mark is due. */
  behind(): Set<string> {
    const out = new Set<string>();
    if (this.#held.size === 0) return out;
    for (const w of this.#windows.values()) {
      if (!w.open) continue;
      for (const held of this.#held.values()) {
        if (held.window !== w.id && held.died > w.seen) {
          out.add(w.id);
          break;
        }
      }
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
