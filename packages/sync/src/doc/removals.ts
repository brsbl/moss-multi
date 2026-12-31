// Deletion events (A§14): every act that removes words from a note is one event in its History, with who did it
// (a person or an agent), when, and the removed content itself as markdown (formatting, images and the comments that
// were on it), so it can be restored long after the note's own tree has forgotten the deleted lines.
//
// The rule for one event:
// - A run of removals by one person or agent is one event while each follows the last within REMOVAL_SETTLE_MS and
//   lands in the same place: a block the run already touched, or the block next to one.
// - Removing your own words within OWN_TYPING_MS of typing them is typing, not an event (fixing a typo as you go).
// - When the run settles, the note before it is compared with the note after it. Only words that are gone from the
//   note then are the event: an undo inside the run, or a block turned into another kind of block, leaves nothing
//   gone, so it leaves no event.
// - An agent's push is one act: every passage it removes is one event.
// - Someone whose words in the place were typed within TYPING_NOW_MS is told who removed them, once the words are
//   really gone (checked ANNOUNCE_MS after the removal, so bolding, Enter or turning a block into another kind tells
//   no one), and only them: the message goes to their own sockets, never to anyone else's.
// - Each passage is restored at most once: the server records the restore before the words go back, and refuses a
//   second one, or one whose words are already back in the note. The restore is then tracked by what it put in (its
//   Yjs items): once those are all gone (an undo), it can be restored again.
// Notes from before events were recorded have none; nothing is inferred for them.
import * as Y from 'yjs';
import { diffText } from '@moss-multi/core/history-diff';
import type { RemovalBroadcast } from '@moss-multi/protocol/sync';
import type { VersionContent } from './version-content.ts';

/** A run of removals settles this long after its last removal. */
export const REMOVAL_SETTLE_MS = 4_000;
/** Your own words removed within this long of typing them are a typing fix, never an event. */
export const OWN_TYPING_MS = 60_000;
/** Someone whose words in the removed place were typed within this long is told who removed them. */
export const TYPING_NOW_MS = 30_000;
/** Events a note keeps, newest first; older ones are pruned. */
export const REMOVALS_KEPT = 300;
/** Bytes of events a note keeps (passages and the notes they are shown in); the oldest are pruned past it. */
export const REMOVAL_BYTES_PER_NOTE = 8 * 1024 * 1024;
/** The note as it was is kept with an event only up to this size; a larger one keeps the passages alone. */
export const REMOVAL_SNAPSHOT_MAX = 1024 * 1024;
/** One event's passages are kept up to this many bytes; past it the passage is cut and says so. */
export const REMOVAL_PASSAGES_MAX = 512 * 1024;
/** Markdown kept on each side of a passage. */
const CONTEXT_CHARS = 200;
/** How many clock checkpoints are kept per writer, to tell when an item was typed. */
const SAMPLES_PER_CLIENT = 400;
/** The message waits this long to see that the words are really gone. */
export const ANNOUNCE_MS = 700;
/** Typing times are written to storage at most this often per writer (and once more after), so a wake keeps them. */
const SAMPLE_WRITE_MS = 1_000;
/** History's changed time is written at most this often per person (and once more after). */
const CHANGED_WRITE_MS = 5_000;
/** A short passage is only "already back" when this much of its context is beside it too. */
const BACK_CONTEXT = 20;
/** A restore recorded but not yet told what it put in stands this long: its words may still be on their way. */
export const RESTORE_CLAIM_MS = 120_000;

export type RemoverKind = 'user' | 'agent';

/** Who removed: a principal, as the DocDO knows it. */
export interface Remover {
  id: string;
  name: string;
  kind: RemoverKind;
}

/** Where a passage was, as positions in the note's Y.Doc: inside the block that held the words, and in the root. */
export interface RemovedPlace {
  /** Y.RelativePosition JSON inside the block that held the words, or null when whole blocks went. */
  inline: Record<string, unknown> | null;
  /** Y.RelativePosition JSON in the note's root, at the top-level block. */
  root: Record<string, unknown> | null;
}

/** A comment that sat on the removed words. */
export interface RemovedComment {
  id: string;
  quote: string;
  /** The comment record as it was (its Y.Map('comments') entry). */
  record: unknown;
}

export interface RemovedPassage {
  /** The removed content as markdown. */
  markdown: string;
  /** Its place in the event's before markdown. */
  start: number;
  end: number;
  /** Whole lines (blocks), not words inside a line. */
  whole: boolean;
  place: RemovedPlace;
  comments: RemovedComment[];
  /** Up to CONTEXT_CHARS of the note's markdown on each side: where it goes back when its place is gone. */
  context: { before: string; after: string };
  /** Cut at REMOVAL_PASSAGES_MAX. */
  cut?: boolean;
}

export interface RemovalRestore {
  passage: number;
  by: string;
  byName: string;
  at: number;
  /** What the restore put in: the restorer's Yjs client and its clocks. It stands while any of them is in the note. */
  items?: RestoredItems;
}

export interface RestoredItems {
  client: number;
  from: number;
  to: number;
}

/** Whether any of items is still in doc; items not arrived yet count as in. */
export function itemsStand(doc: Y.Doc, items: RestoredItems): boolean {
  if (Y.getState(doc.store, items.client) < items.to) return true;
  const structs = doc.store.clients.get(items.client);
  if (!structs) return false;
  let index: number;
  try {
    index = Y.findIndexSS(structs, items.from);
  } catch {
    return false;
  }
  for (; index < structs.length; index += 1) {
    const struct = structs[index]!;
    if (struct.id.clock >= items.to) break;
    if (struct instanceof Y.Item && !struct.deleted && struct.countable) return true;
  }
  return false;
}

/** One deletion event, as History lists it. */
export interface RemovalMeta {
  id: string;
  at: number;
  by: string;
  byName: string;
  byKind: RemoverKind;
  /** Whose words were removed: principals the note recorded as writing them; empty when unknown. */
  authorIds: string[];
  passages: RemovedPassage[];
  restored: RemovalRestore[];
  /** Whether the note as it was is kept (before). */
  hasBefore: boolean;
}

/** One deletion event with the note as it was just before, when kept. */
export interface RemovalEvent extends RemovalMeta {
  title: string;
  before: string | null;
}

type Row = {
  id: string;
  at: number;
  by: string;
  by_name: string;
  by_kind: string;
  author_ids: string;
  passages: string;
  restored: string;
  title: string;
  before: string | null;
  bytes: number;
  has?: number;
};

const parse = <T>(text: string | null | undefined, fallback: T): T => {
  try {
    return text ? (JSON.parse(text) as T) : fallback;
  } catch {
    return fallback;
  }
};

const encoder = new TextEncoder();
const bytesOf = (text: string) => encoder.encode(text).byteLength;

export interface RemovalBounds {
  kept: number;
  bytes: number;
}

export const REMOVAL_BOUNDS: RemovalBounds = { kept: REMOVALS_KEPT, bytes: REMOVAL_BYTES_PER_NOTE };

/**
 * The note's record of who wrote which Yjs client, its deletion events, and who last saw History. A client id names
 * one principal; one seen from two principals is recorded as unknown, so its words are never named.
 */
export class RemovalLog {
  readonly #writers = new Map<number, string>();
  readonly #samples = new Map<number, [clock: number, at: number][]>();
  /** When each writer's typing times were last written, and the timer that writes the latest once more. */
  readonly #samplesWritten = new Map<number, number>();
  readonly #sampleTimers = new Map<number, ReturnType<typeof setTimeout>>();
  #sampleWrites = 0;
  /** Changed times not yet written, per person, with when each person's was last written. */
  readonly #changedPending = new Map<string, number>();
  readonly #changedWritten = new Map<string, number>();
  #changedTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly sql: SqlStorage, private readonly bounds: () => RemovalBounds = () => REMOVAL_BOUNDS) {
    sql.exec('CREATE TABLE IF NOT EXISTS writers (client INTEGER PRIMARY KEY, principal TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS removals (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL, '
      + 'by_name TEXT NOT NULL, by_kind TEXT NOT NULL, author_ids TEXT NOT NULL, passages TEXT NOT NULL, restored TEXT NOT NULL, '
      + 'title TEXT NOT NULL, before TEXT, bytes INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS history_seen (principal TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS history_changed (principal TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS writer_times (client INTEGER NOT NULL, clock INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (client, clock))');
    for (const row of sql.exec<{ client: number; principal: string }>('SELECT client, principal FROM writers').toArray()) {
      this.#writers.set(Number(row.client), row.principal);
    }
    // Typing times survive a wake: the message to someone typing must not depend on the instance staying up. Only the
    // last OWN_TYPING_MS are ever read, so older ones go.
    sql.exec('DELETE FROM writer_times WHERE at < ?', Date.now() - OWN_TYPING_MS);
    for (const row of sql.exec<{ client: number; clock: number; at: number }>('SELECT client, clock, at FROM writer_times ORDER BY client, clock').toArray()) {
      const client = Number(row.client);
      const samples = this.#samples.get(client) ?? [];
      samples.push([Number(row.clock), Number(row.at)]);
      this.#samples.set(client, samples);
    }
  }

  /** A frame from principal wrote client up to clock at at. */
  wrote(principal: string, client: number, clock: number, at: number): void {
    const known = this.#writers.get(client);
    if (known === undefined) {
      this.#writers.set(client, principal);
      this.sql.exec('INSERT OR REPLACE INTO writers (client, principal) VALUES (?, ?)', client, principal);
    } else if (known !== principal && known !== '') {
      this.#writers.set(client, '');
      this.sql.exec('UPDATE writers SET principal = ? WHERE client = ?', '', client);
    }
    const samples = this.#samples.get(client) ?? [];
    const last = samples[samples.length - 1];
    if (last && last[1] === at) last[0] = clock;
    else samples.push([clock, at]);
    if (samples.length > SAMPLES_PER_CLIENT) samples.shift();
    this.#samples.set(client, samples);
    const written = this.#samplesWritten.get(client);
    if (written === undefined || at - written >= SAMPLE_WRITE_MS) this.#writeSamples(client, at);
    else if (!this.#sampleTimers.has(client)) {
      this.#sampleTimers.set(client, setTimeout(() => this.#writeSamples(client, at + SAMPLE_WRITE_MS), SAMPLE_WRITE_MS));
    }
  }

  /** Writes client's latest typing time, and drops the stored ones memory no longer keeps. */
  #writeSamples(client: number, at: number): void {
    const timer = this.#sampleTimers.get(client);
    if (timer) clearTimeout(timer);
    this.#sampleTimers.delete(client);
    const samples = this.#samples.get(client);
    const last = samples?.[samples.length - 1];
    if (!samples || !last) return;
    try {
      this.sql.exec('INSERT OR REPLACE INTO writer_times (client, clock, at) VALUES (?, ?, ?)', client, last[0], last[1]);
      if (samples.length >= SAMPLES_PER_CLIENT) this.sql.exec('DELETE FROM writer_times WHERE client = ? AND clock < ?', client, samples[0]![0]);
      if ((this.#sampleWrites += 1) % 100 === 0) this.sql.exec('DELETE FROM writer_times WHERE at < ?', at - OWN_TYPING_MS);
      this.#samplesWritten.set(client, at);
    } catch {
      // A dead storage handle (an evicted instance's timer): the next instance reads what was written.
    }
  }

  /** Who wrote client, or null when unknown (before this was recorded, or seen from two principals). */
  writerOf(client: number): string | null {
    const known = this.#writers.get(client);
    return known ? known : null;
  }

  /** When the item at clock of client was written, as far as this instance saw it; null when it did not. */
  typedAt(client: number, clock: number): number | null {
    const samples = this.#samples.get(client);
    if (!samples) return null;
    for (const [upTo, at] of samples) if (clock < upTo) return at;
    return null;
  }

  insert(event: RemovalEvent): void {
    const passages = JSON.stringify(event.passages);
    const before = event.before !== null && bytesOf(event.before) <= REMOVAL_SNAPSHOT_MAX ? event.before : null;
    const bytes = bytesOf(passages) + (before === null ? 0 : bytesOf(before));
    this.sql.exec(
      'INSERT INTO removals (id, seq, at, by, by_name, by_kind, author_ids, passages, restored, title, before, bytes) '
      + 'VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM removals), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      event.id, event.at, event.by, event.byName, event.byKind, JSON.stringify(event.authorIds), passages,
      JSON.stringify(event.restored), event.title, before, bytes,
    );
    this.#prune();
  }

  /**
   * Keeps the newest events within their count and bytes: past the bytes, the oldest events first lose the note they
   * are shown in, then go whole. The newest event is always kept.
   */
  #prune(): void {
    const { kept, bytes } = this.bounds();
    const rows = this.sql.exec<{ id: string; bytes: number; before_bytes: number }>(
      'SELECT id, bytes, COALESCE(LENGTH(CAST(before AS BLOB)), 0) AS before_bytes FROM removals ORDER BY seq DESC',
    ).toArray();
    let total = 0;
    rows.forEach((row, index) => {
      const size = Number(row.bytes);
      if (index === 0) {
        total += size;
        return;
      }
      if (index >= kept) {
        this.sql.exec('DELETE FROM removals WHERE id = ?', row.id);
        return;
      }
      if (total + size <= bytes) {
        total += size;
        return;
      }
      const lean = size - Number(row.before_bytes);
      if (Number(row.before_bytes) > 0 && total + lean <= bytes) {
        this.sql.exec('UPDATE removals SET before = NULL, bytes = ? WHERE id = ?', lean, row.id);
        total += lean;
        return;
      }
      this.sql.exec('DELETE FROM removals WHERE id = ?', row.id);
    });
  }

  #meta(row: Row): RemovalMeta {
    return {
      id: row.id,
      at: Number(row.at),
      by: row.by,
      byName: row.by_name,
      byKind: row.by_kind === 'agent' ? 'agent' : 'user',
      authorIds: parse<string[]>(row.author_ids, []),
      passages: parse<RemovedPassage[]>(row.passages, []),
      restored: parse<RemovalRestore[]>(row.restored, []),
      hasBefore: row.has !== undefined ? Boolean(row.has) : row.before !== null,
    };
  }

  /** Newest first, without the notes they are shown in. */
  list(): RemovalMeta[] {
    return this.sql.exec<Row>('SELECT id, at, by, by_name, by_kind, author_ids, passages, restored, title, NULL AS before, bytes, '
      + '(before IS NOT NULL) AS has FROM removals ORDER BY seq DESC').toArray().map((row) => this.#meta(row));
  }

  get(id: string): RemovalEvent | null {
    const [row] = this.sql.exec<Row>('SELECT * FROM removals WHERE id = ?', id).toArray();
    return row ? { ...this.#meta(row), title: row.title, before: row.before } : null;
  }

  /**
   * Records that a passage of the event id is being restored, before its words go back, so it happens once: 'already'
   * when it was restored and not undone, or when markdown (the note now) already holds its words where they were.
   */
  restored(id: string, restore: RemovalRestore, doc: Y.Doc, markdown?: string): 'ok' | 'missing' | 'already' {
    const event = this.get(id);
    if (!event || !Number.isInteger(restore.passage) || restore.passage < 0 || restore.passage >= event.passages.length) return 'missing';
    const had = event.restored.find((entry) => entry.passage === restore.passage);
    // One recorded and not undone (what it put in is still there, or still on its way) is the restore.
    if (had && stands(had, doc, restore.at)) return 'already';
    // The words are back another way: the deleter undid it.
    if (markdown !== undefined && alreadyBack(this.#copies(event, restore.passage, markdown, doc, restore.at))) return 'already';
    const kept = event.restored.filter((entry) => entry.passage !== restore.passage);
    this.sql.exec('UPDATE removals SET restored = ? WHERE id = ?', JSON.stringify([...kept, restore]), id);
    return 'ok';
  }

  /** The copies of a passage's words in markdown, and what other deletions of the same words account for. */
  #copies(event: RemovalEvent, index: number, markdown: string, doc: Y.Doc, now: number): Copies {
    const passage = event.passages[index]!;
    const same = spaced(passage.markdown).trim();
    const copies: Copies = { back: isBack(passage, markdown), now: occurrences(passage.markdown, markdown), before: 0, restored: 0, elsewhere: 0, takenLater: 0 };
    const events = this.list();
    const at = events.findIndex((other) => other.id === event.id);
    events.forEach((other, n) => {
      const standing = this.standing(other, doc, now);
      other.passages.forEach((words, i) => {
        if (spaced(words.markdown).trim() !== same || (other.id === event.id && i === index)) return;
        // Newest first: one listed before this event came after it, and took a copy the note held before this one.
        if (other.id !== event.id && n < at) copies.takenLater += 1;
        if (standing.some((entry) => entry.passage === i)) copies.restored += 1;
        // One before it is not in before, so a copy past that may be its undo even when its own neighbours have gone.
        else if (other.id !== event.id && (n > at || isBack(words, markdown))) copies.elsewhere += 1;
      });
    });
    copies.before = event.before !== null ? occurrences(passage.markdown, event.before) : copies.takenLater + 1;
    return copies;
  }

  /** What the restore of passage by principal put in, told once it is in: the restore stands while that does. */
  attach(id: string, passage: number, principal: string, items: RestoredItems): boolean {
    const event = this.get(id);
    const entry = event?.restored.find((e) => e.passage === passage && e.by === principal);
    if (!event || !entry) return false;
    entry.items = items;
    this.sql.exec('UPDATE removals SET restored = ? WHERE id = ?', JSON.stringify(event.restored), id);
    return true;
  }

  /** The restores of event that still stand: one undone (what it put in is gone) no longer counts, so History offers Restore again. */
  standing(event: Pick<RemovalMeta, 'restored'>, doc: Y.Doc, now: number): RemovalRestore[] {
    return event.restored.filter((entry) => stands(entry, doc, now));
  }

  /** The restore of passage by principal was undone, or never landed: it can be restored again. */
  release(id: string, passage: number, principal: string): boolean {
    const event = this.get(id);
    if (!event) return false;
    const kept = event.restored.filter((entry) => !(entry.passage === passage && entry.by === principal));
    if (kept.length === event.restored.length) return false;
    this.sql.exec('UPDATE removals SET restored = ? WHERE id = ?', JSON.stringify(kept), id);
    return true;
  }

  /**
   * principal changed the note at at. Written at most every CHANGED_WRITE_MS per person, the latest time once more
   * after that, and read with what is not written yet, so a later seen time never hides a change.
   */
  changed(principal: string, at: number): void {
    const written = this.#changedWritten.get(principal);
    if (written === undefined || at - written >= CHANGED_WRITE_MS) {
      this.#changedPending.delete(principal);
      this.#writeChanged(principal, at);
      return;
    }
    this.#changedPending.set(principal, at);
    this.#changedTimer ??= setTimeout(() => this.flushChanged(), CHANGED_WRITE_MS);
  }

  #writeChanged(principal: string, at: number): void {
    try {
      this.sql.exec('INSERT OR REPLACE INTO history_changed (principal, at) VALUES (?, ?)', principal, at);
      this.#changedWritten.set(principal, at);
    } catch {
      // A dead storage handle (an evicted instance's timer).
    }
  }

  /** Writes every changed time not written yet. */
  flushChanged(): void {
    if (this.#changedTimer) clearTimeout(this.#changedTimer);
    this.#changedTimer = null;
    const pending = [...this.#changedPending];
    this.#changedPending.clear();
    for (const [principal, at] of pending) this.#writeChanged(principal, at);
  }

  /** principal saw the note as it is at at: History opened, or their last socket left. */
  seen(principal: string, at: number): void {
    this.sql.exec('INSERT OR REPLACE INTO history_seen (principal, at) VALUES (?, ?)', principal, at);
  }

  /** A first visit counts as seen, so a note opened for the first time raises no dot. */
  visited(principal: string, at: number): void {
    this.sql.exec('INSERT OR IGNORE INTO history_seen (principal, at) VALUES (?, ?)', principal, at);
  }

  /** Whether anyone but principal changed the note since principal last saw it. Their own edits never count. */
  unseen(principal: string): boolean {
    const [seen] = this.sql.exec<{ at: number }>('SELECT at FROM history_seen WHERE principal = ?', principal).toArray();
    const since = seen ? Number(seen.at) : 0;
    for (const [who, at] of this.#changedPending) if (who !== principal && at > since) return true;
    const [row] = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM history_changed WHERE principal != ? AND at > ?', principal, since).toArray();
    return Number(row?.n ?? 0) > 0;
  }
}

/** A restore stands while what it put in is in the note, or, not told yet, for RESTORE_CLAIM_MS. */
function stands(entry: RemovalRestore, doc: Y.Doc, now: number): boolean {
  return entry.items ? itemsStand(doc, entry.items) : now - entry.at < RESTORE_CLAIM_MS;
}

/**
 * Whether markdown (the note now) already holds passage's words where they were: someone undid the deletion, or
 * restored it another way. A short passage needs some of its context beside it, so the same word elsewhere is not it.
 */
/** A passage's words in the note at a Restore click, counted spacing aside. */
export interface Copies {
  /** They stand where they were, by their context (isBack). */
  back: boolean;
  /** Copies in the note now. */
  now: number;
  /** Copies just before this deletion, its own included. */
  before: number;
  /** Copies other passages' standing restores put back. */
  restored: number;
  /** Other deletions of the same words, not restored, whose undo may be what is back: each earlier one, and each later one standing where it was. */
  elsewhere: number;
  /** Deletions of the same words after this one. */
  takenLater: number;
}

/**
 * Whether a passage is back already, so Restore is refused: its words stand where they were, and the copies left
 * once others' restores and undos are taken out are as many as before it went, less the copies taken since. When
 * the copies cannot tell whose words are back, it restores: an extra copy can be deleted, a refused Restore is lost words.
 */
export const alreadyBack = (c: Copies): boolean => c.back && c.now - c.restored - c.elsewhere >= c.before - c.takenLater;

/** Spacing aside: a table row comes back padded as the export pads it. */
const spaced = (text: string) => text.replace(/\s+/g, ' ');

/** How often words stand in note, spacing aside. */
export function occurrences(words: string, note: string): number {
  const needle = spaced(words).trim();
  const hay = spaced(note);
  if (!needle) return 0;
  let count = 0;
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + needle.length)) count += 1;
  return count;
}

export function isBack(passage: Pick<RemovedPassage, 'markdown' | 'context' | 'cut'>, markdown: string): boolean {
  const norm = spaced;
  const note = norm(markdown);
  const words = norm(passage.markdown).trim();
  if (!words || passage.cut) return false;
  if (!note.includes(words)) return false;
  const before = norm(passage.context.before.slice(-BACK_CONTEXT)).trimStart();
  const after = norm(passage.context.after.slice(0, BACK_CONTEXT)).trimEnd();
  if (!before && !after) return true;
  return (before.length > 0 && note.includes(norm(before + passage.markdown).trimStart())) || (after.length > 0 && note.includes(norm(passage.markdown + after).trimEnd()));
}

/** One stretch of removed content inside one top-level block. */
export interface Group {
  /** The top-level block's item id. */
  key: string;
  topIndex: number;
  whole: boolean;
  /** The removed characters in it. */
  text: string;
  /** How deep the place's parent is under the root: a list item's place is in its list (1), its words' in it (2). */
  depth: number;
  place: RemovedPlace;
}

/** Lines whole passages take, for the message's noun ("this line", "these lines"). */
export const linesOfPassages = (passages: Pick<RemovedPassage, 'markdown' | 'whole'>[]): number =>
  passages.filter((passage) => passage.whole).reduce((sum, passage) => sum + passage.markdown.split('\n').filter((line) => line.trim()).length, 0);

/** Lines groups remove whole, when the passages are not worked out (a note past REMOVAL_SNAPSHOT_MAX). */
export const linesOf = (groups: Group[]): number => groups.filter((group) => group.whole).length;

/** How many types lie between type and the root. */
function depthOf(type: Y.AbstractType<unknown>, root: Y.AbstractType<unknown>): number {
  let depth = 0;
  let current: Y.AbstractType<unknown> | null = type;
  while (current && current !== root) {
    depth += 1;
    current = (current._item?.parent as Y.AbstractType<unknown> | undefined) ?? null;
  }
  return depth;
}

/** What one write removes from the note. */
export interface Scan {
  /** Every removed character. */
  text: string;
  embeds: number;
  /** What each removed embed says of itself (a picture's address and description, a code block's language). */
  embedTexts: string[];
  authors: Set<string>;
  /** Some removed content has no known writer. */
  unknown: boolean;
  /** Every removed character was typed by the remover within OWN_TYPING_MS: a typing fix. */
  ownFresh: boolean;
  /** Some removed content was written by someone else the note knows (unknown writers are never guessed at). */
  others: boolean;
  /** Others whose words here were typed within TYPING_NOW_MS. */
  typingNow: Set<string>;
  /** Top-level blocks touched, and their neighbours. */
  blocks: Set<string>;
  groups: Group[];
}

type DeleteRanges = { clients: Map<number, { clock: number; len: number }[]> };

const CHAR = /[\p{L}\p{N}]/gu;
/** The letters and digits of a text, lowercased: what a passage is checked against. */
const charsOf = (text: string): string[] => text.toLowerCase().match(CHAR) ?? [];
const idOf = (item: Y.Item) => item.id.client + ':' + item.id.clock;

/** The top-level block holding item, or null when it is not in the note's body. */
function topOf(item: Y.Item, root: Y.AbstractType<unknown>): Y.Item | null {
  let current: Y.Item | null = item;
  while (current) {
    if (current.parent === root) return current;
    current = (current.parent as Y.AbstractType<unknown>)._item;
  }
  return null;
}

/** The live index of target (and offset characters into it) among the countable items of type. */
function indexIn(type: Y.AbstractType<unknown>, target: Y.Item, offset: number): number {
  let index = 0;
  for (let item = type._start; item && item !== target; item = item.right) if (!item.deleted && item.countable) index += item.length;
  return index + offset;
}

const relJSON = (type: Y.AbstractType<unknown>, index: number): Record<string, unknown> | null => {
  try {
    return Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(type, index)) as Record<string, unknown>;
  } catch {
    return null;
  }
};

const isEmbed = (content: Y.Item['content']) =>
  content instanceof Y.ContentEmbed || (content instanceof Y.ContentType && content.type instanceof Y.XmlElement);

function inRanges(ds: DeleteRanges, item: Y.Item): boolean {
  const ranges = ds.clients.get(item.id.client);
  return !!ranges?.some(({ clock, len }) => item.id.clock >= clock && item.id.clock < clock + len);
}

const emptyScan = (ownFresh: boolean): Scan => ({
  text: '', embeds: 0, embedTexts: [], authors: new Set(), unknown: false, ownFresh, others: false, typingNow: new Set(), blocks: new Set(), groups: [],
});

/** Marks the text of an embed inside a block (a picture in a list item, a formula in a paragraph): it is no block of its own. */
const INLINE = '\u0000';

/** The words an embed carries in its attributes, to tell one picture or code block from its neighbour. */
function embedText(content: Y.Item['content']): string {
  if (content instanceof Y.ContentEmbed) return JSON.stringify(content.embed);
  if (content instanceof Y.ContentType && content.type instanceof Y.XmlElement) {
    return Object.values(content.type.getAttributes()).filter((value): value is string => typeof value === 'string').join(' ');
  }
  return '';
}

/**
 * Each live body item a delete set names, with the part of it named. Read-only, so no struct is split: safe before
 * the write applies.
 */
export function eachDeleted(doc: Y.Doc, ds: DeleteRanges, visit: (struct: Y.Item, from: number, to: number) => void): void {
  for (const [client, ranges] of ds.clients) {
    const structs = doc.store.clients.get(client);
    if (!structs || structs.length === 0) continue;
    for (const { clock, len } of ranges) {
      const end = clock + len;
      const last = structs[structs.length - 1]!;
      if (clock >= last.id.clock + last.length || end <= structs[0]!.id.clock) continue;
      let index: number;
      try {
        index = Y.findIndexSS(structs, Math.max(clock, structs[0]!.id.clock));
      } catch {
        continue;
      }
      for (; index < structs.length; index += 1) {
        const struct = structs[index]!;
        if (struct.id.clock >= end) break;
        if (!(struct instanceof Y.Item) || struct.deleted || struct.parentSub !== null) continue;
        const from = Math.max(0, clock - struct.id.clock);
        const to = Math.min(struct.length, end - struct.id.clock);
        if (to <= from) continue;
        visit(struct, from, to);
      }
    }
  }
}

/**
 * What a delete set removes from doc that is still there: words, embeds, their writers and places. Read-only, so no
 * struct is split: safe before the write applies. Null when it removes nothing in the body.
 */
export function scanRemoval(doc: Y.Doc, ds: DeleteRanges, remover: string, log: RemovalLog, now: number): Scan | null {
  const root = doc.get('root', Y.XmlText) as unknown as Y.AbstractType<unknown>;
  const scan = emptyScan(true);
  const groups = new Map<string, Group & { firstAt: number }>();
  let any = false;
  eachDeleted(doc, ds, (struct, from, to) => {
    const content = struct.content;
    const top = topOf(struct, root);
    if (!top) return;
    let text = '';
    const embed = isEmbed(content);
    if (content instanceof Y.ContentString) text = content.str.slice(from, to);
    else if (!(content instanceof Y.ContentType) && !embed) return;
    any = true;
    const writer = log.writerOf(struct.id.client);
    if (writer) scan.authors.add(writer);
    else scan.unknown = true;
    if (writer && writer !== remover) scan.others = true;
    const typed = log.typedAt(struct.id.client, struct.id.clock + from);
    if ((text || embed) && (writer !== remover || typed === null || now - typed > OWN_TYPING_MS)) scan.ownFresh = false;
    if (writer && writer !== remover && typed !== null && now - typed <= TYPING_NOW_MS && text) scan.typingNow.add(writer);
    if (embed) {
      scan.embeds += 1;
      scan.embedTexts.push((top === struct ? '' : INLINE) + embedText(content));
    }
    scan.blocks.add(idOf(top));
    let left = top.left;
    while (left && left.deleted) left = left.left;
    let right = top.right;
    while (right && right.deleted) right = right.right;
    if (left) scan.blocks.add(idOf(left));
    if (right) scan.blocks.add(idOf(right));
    const key = idOf(top);
    const whole = top === struct || inRanges(ds, top);
    const parent = struct.parent as Y.AbstractType<unknown>;
    const inside = !whole && parent !== root;
    let group = groups.get(key);
    if (!group) {
      const topIndex = indexIn(root, top, 0);
      group = { key, topIndex, whole, text: '', depth: Infinity, firstAt: Infinity, place: { inline: null, root: relJSON(root, topIndex) } };
      groups.set(key, group);
    }
    if (inside) {
      // The shallowest removed point in the block is where its content goes back: a list item's place in its list
      // (or a table row's in its table), not the words inside it, which go with it. Among those, the earliest.
      const depth = depthOf(parent, root);
      const at = indexIn(parent, struct, from);
      if (depth < group.depth || (depth === group.depth && at < group.firstAt)) {
        group.depth = depth;
        group.firstAt = at;
        group.place = { ...group.place, inline: relJSON(parent, at) };
      }
    }
    if (text) group.text += text;
  });
  if (!any) return null;
  for (const group of groups.values()) {
    scan.text += group.text;
    scan.groups.push({ key: group.key, topIndex: group.topIndex, whole: group.whole, text: group.text, depth: group.depth, place: group.place });
  }
  scan.groups.sort((a, b) => a.topIndex - b.topIndex);
  if (charsOf(scan.text).length === 0 && scan.embeds === 0) scan.ownFresh = true;
  return scan;
}

/** What a server write's own transaction removed, read in its afterTransaction while deleted items hold their content. */
export function scanTransaction(transaction: Y.Transaction, remover: string, log: RemovalLog, now: number): Scan | null {
  const root = transaction.doc.get('root', Y.XmlText) as unknown as Y.AbstractType<unknown>;
  const scan = emptyScan(false);
  let any = false;
  Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
    if (!(struct instanceof Y.Item) || struct.parentSub !== null) return;
    // Inserted and removed by the same write: never in the note.
    if (struct.id.clock >= (transaction.beforeState.get(struct.id.client) ?? 0)) return;
    const top = topOf(struct, root);
    if (!top) return;
    const content = struct.content;
    if (content instanceof Y.ContentString) scan.text += content.str;
    else if (isEmbed(content)) {
      scan.embeds += 1;
      scan.embedTexts.push((top === struct ? '' : INLINE) + embedText(content));
    } else if (!(content instanceof Y.ContentType)) return;
    any = true;
    const writer = log.writerOf(struct.id.client);
    if (writer) scan.authors.add(writer);
    else scan.unknown = true;
    if (writer && writer !== remover) scan.others = true;
    const typed = log.typedAt(struct.id.client, struct.id.clock);
    if (writer && writer !== remover && typed !== null && now - typed <= TYPING_NOW_MS && content instanceof Y.ContentString) scan.typingNow.add(writer);
    if (top && content instanceof Y.ContentType && top === struct) scan.groups.push({ key: idOf(top), topIndex: -1, whole: true, text: '', depth: 0, place: { inline: null, root: null } });
  });
  return any ? scan : null;
}

/** Whether a passage's letters are what the removals took (at least 60% of them), or an embed the removals took. */
function evidenced(markdown: string, removed: Map<string, number>, embeds: number): boolean {
  // A block that holds its content as a value, not as text (a code block, a picture, a sketch, an embed): its removal
  // is evidenced by the embed that went.
  if (embeds > 0 && /^\s*(?:```|~~~|\$\$|!\[|<|\{\{)/.test(markdown)) return true;
  const chars = charsOf(markdown.replace(/\]\([^)]*\)/g, ']'));
  if (chars.length === 0) {
    if (embeds > 0 && /!\[|<|\{\{/.test(markdown)) return true;
    // Punctuation alone ("!!", "---") is evidenced by the same marks among what went.
    const marks = [...markdown.replace(/\s+/g, '')];
    const left = new Map(removed);
    return marks.length > 0 && marks.every((mark) => {
      const n = left.get(mark) ?? 0;
      left.set(mark, n - 1);
      return n > 0;
    });
  }
  const bag = new Map(removed);
  let found = 0;
  for (const char of chars) {
    const left = bag.get(char) ?? 0;
    if (left > 0) {
      found += 1;
      bag.set(char, left - 1);
    }
  }
  return found / chars.length >= 0.6;
}

/** Where each fence line of markdown starts, in order. */
function fenceLines(markdown: string): number[] {
  const out: number[] = [];
  let from = 0;
  for (const line of markdown.split('\n')) {
    if (FENCE_OPEN.test(line)) out.push(from);
    from += line.length + 1;
  }
  return out;
}

/** How many of the sorted offsets are below at. */
function below(offsets: number[], at: number): number {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (offsets[mid]! < at) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * A removed span the diff placed among equal characters, moved to where it takes whole lines and cuts no fenced
 * block: two code blocks side by side end and start alike, so "```\n\n```plaintext\ncode" and its block are the
 * same removal, and only the block is right.
 */
function aligned(source: string, start: number, end: number, fences: number[]): [number, number] {
  let s0 = start;
  let e0 = end;
  for (let n = 0; n < 10_000 && s0 > 0 && source[s0 - 1] === source[e0 - 1]; n += 1) {
    s0 -= 1;
    e0 -= 1;
  }
  const whole = (s: number, e: number) => (s === 0 || source[s - 1] === '\n') && (e === source.length || source[e] === '\n' || source[e - 1] === '\n');
  const fair = (s: number, e: number) => below(fences, s) % 2 === 0 && below(fences, e) % 2 === 0;
  let fallback: [number, number] | null = null;
  for (let n = 0; n < 20_000; n += 1) {
    const s = s0 + n;
    const e = e0 + n;
    if (n > 0 && (e > source.length || source[s - 1] !== source[e - 1])) break;
    if (whole(s, e)) {
      if (fair(s, e)) return [s, e];
      fallback ??= [s, e];
    }
  }
  return fallback ?? [start, end];
}

/** A passage's lines as units: a fenced block, a formula or a callout or tabs is one, each other line its own. */
interface Unit {
  start: number;
  end: number;
  /** Its content is a value, not note text: matched to an embed that went, not by letters. */
  value: boolean;
}

const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;
/** A list item's or a quote's marks before a line's own content ("- ", "> ", "1. "). */
const markLength = (line: string) => /^\s*(?:>\s?)*(?:[-*+]\s+|\d+[.)]\s+)?/.exec(line)?.[0].length ?? 0;
/** A line whose own content may be an embed (a picture, an html block, an embed), in a list item or a quote too. */
const isValueLine = (line: string) => /^(?:!\[|<|\{\{)/.test(line.slice(markLength(line)));
const isOpenContainer = (line: string) => line.trimStart().startsWith(':::') && line.trim().length > 3;
const isCloseContainer = (line: string) => line.trim() === ':::';

/**
 * The units of source between start and end (whole lines): a fenced block, a formula block, a callout or tabs is one,
 * each other line its own. A unit that looks like a value (a picture, code, a formula, an embed) is only a candidate:
 * it is one when an embed that went is it, and is judged by its words otherwise ("$20 for lunch", "< 5 items").
 */
function unitsOf(source: string, start: number, end: number): Unit[] {
  const lines: { from: number; text: string }[] = [];
  let from = start;
  for (const text of source.slice(start, end).split('\n')) {
    lines.push({ from, text });
    from += text.length + 1;
  }
  const units: Unit[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.text.trim()) continue;
    let last = index;
    let value: boolean;
    const fence = FENCE_OPEN.exec(line.text)?.[1];
    if (fence) {
      value = true;
      while (last + 1 < lines.length && !lines[last + 1]!.text.trimStart().startsWith(fence)) last += 1;
      if (last + 1 < lines.length) last += 1;
    } else if (line.text.trim() === '$$') {
      // A formula block: its opening line alone, its closing line alone.
      value = true;
      while (last + 1 < lines.length && lines[last + 1]!.text.trim() !== '$$') last += 1;
      if (last + 1 < lines.length) last += 1;
    } else if (isOpenContainer(line.text)) {
      let depth = 1;
      while (last + 1 < lines.length && depth > 0) {
        last += 1;
        const next = lines[last]!.text;
        if (isOpenContainer(next)) depth += 1;
        else if (isCloseContainer(next)) depth -= 1;
      }
      value = !charsOf(lines.slice(index, last + 1).map((l) => l.text).join('\n')).length;
    } else {
      const own = line.text.trim();
      value = isValueLine(line.text) || (own.length > 4 && own.startsWith('$$') && own.endsWith('$$'));
    }
    const close = lines[last]!;
    units.push({ start: line.from, end: close.from + close.text.length, value });
    index = last;
  }
  return units;
}

/** The share of chars (a text's letters, its link addresses included) found in bag (taken out of it). */
function overlapOf(chars: string[], bag: Map<string, number>): number {
  let found = 0;
  for (const char of chars) {
    const left = bag.get(char) ?? 0;
    if (left > 0) {
      found += 1;
      bag.set(char, left - 1);
    }
  }
  return chars.length ? found / chars.length : 0;
}

/** The letters of text, counted. */
function countOf(text: string): Map<string, number> {
  const bag = new Map<string, number>();
  for (const char of charsOf(text)) bag.set(char, (bag.get(char) ?? 0) + 1);
  return bag;
}

/** The share of markdown's letters found in bag, taking each one found out of bag. */
function shareOf(markdown: string, bag: Map<string, number>): number {
  const chars = charsOf(markdown.replace(/\]\([^)]*\)/g, ']'));
  if (!chars.length) return 0;
  let found = 0;
  for (const char of chars) {
    const left = bag.get(char) ?? 0;
    if (left > 0) {
      found += 1;
      bag.set(char, left - 1);
    }
  }
  return found / chars.length;
}

/** How many characters a and b share at the start, and then at the end. */
function sharedEnds(a: string, b: string): [number, number] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  return [head, tail];
}

/** AnchorSpans JSON: comment id to [first, last, kind, text]. */
const anchorsOf = (json: string): Record<string, [number, number, string, string]> => parse(json, {});

/**
 * The passages gone between before and after that the removals account for, each with its place and the comments
 * that sat on it. Words removed and put back within the run (an undo, or a block turned into another kind of block)
 * are not gone, so they are no passage.
 */
export function passagesOf(before: VersionContent, after: VersionContent, scan: { text: string; embeds: number; embedTexts?: string[]; groups: Group[] }): RemovedPassage[] {
  const bag = new Map<string, number>();
  // Every mark that went, letters and punctuation alike; letters are matched case-blind.
  for (const char of scan.text.toLowerCase().replace(/\s+/g, '')) bag.set(char, (bag.get(char) ?? 0) + 1);
  const spans = diffText(before.markdown, after.markdown);
  const found: { start: number; end: number }[] = [];
  let at = 0;
  spans.forEach((span, index) => {
    if (span.kind === 'insert') return;
    if (span.kind === 'delete') {
      let start = at;
      let end = at + span.text.length;
      // A word replaced by part of itself (a few letters deleted) keeps only the letters that went.
      const next = spans[index + 1];
      if (next?.kind === 'insert') {
        const [head, tail] = sharedEnds(span.text, next.text);
        start += head;
        end -= tail;
      }
      const last = found[found.length - 1];
      if (end > start) {
        if (last && /^\s*$/.test(before.markdown.slice(last.end, start))) last.end = end;
        else found.push({ start, end });
      }
    }
    at += span.text.length;
  });
  // Words that went from one place and came back in another (a line split with Enter, a block moved) are not gone.
  const inserted = spans.filter((span) => span.kind === 'insert').map((span) => span.text).join('\n');
  const beforeAnchors = anchorsOf(before.anchors);
  const afterAnchors = anchorsOf(after.anchors);
  const comments = parse<Record<string, unknown>>(before.comments, {});
  const passages: RemovedPassage[] = [];
  let budget = REMOVAL_PASSAGES_MAX;
  let fences: number[] | null = null;
  const fencesOf = () => (fences ??= fenceLines(before.markdown));
  // Lines gone side by side are one span; when it is not all the remover's (someone else deleted the line, list item
  // or table row beside it at the same time), each line is judged on its own.
  const spansOf = (rawStart: number, rawEnd: number): { start: number; end: number; judged?: boolean }[] => {
    let [start, end] = aligned(before.markdown, rawStart, rawEnd, fencesOf());
    while (start < end && before.markdown[start] === '\n') start += 1;
    while (end > start && before.markdown[end - 1] === '\n') end -= 1;
    const markdown = before.markdown.slice(start, end);
    if (!markdown.includes('\n')) return [{ start, end }];
    const units = unitsOf(before.markdown, start, end);
    if (units.length <= 1 || (!units.some((unit) => unit.value) && evidenced(markdown, bag, scan.embeds))) return [{ start, end }];
    const kept: Unit[] = [];
    // A block that keeps its content as a value (a code block, a picture, a formula, an embed) is one unit, and is the
    // remover's when one of the embeds that went is it: matched by what each says of itself, best match first.
    const values = units.filter((unit) => unit.value);
    const taken = new Set<Unit>();
    // A code block's code is in its payload, named by the payload id among its attributes.
    const payloads = values.length ? parse<Record<string, { text?: unknown; map?: unknown }>>(before.payloads, {}) : {};
    const texts = (scan.embedTexts ?? []).map((sig) => sig + ' ' + sig.split(' ').map((word) => {
      const held = Object.hasOwn(payloads, word) ? payloads[word] : undefined;
      if (!held) return '';
      return (typeof held.text === 'string' ? held.text : JSON.stringify(held.map ?? '')).slice(0, 2000);
    }).join(' '));
    // An embed is the unit that says most of what it says of itself, and only one it is like (half its words at
    // least): an embed inside the remover's own paragraph never takes a picture or code block someone else deleted.
    // Embeds that say nothing of themselves take the candidates left in order.
    // Each block's letters, counted once.
    const valueChars = values.map((unit) => charsOf(before.markdown.slice(unit.start, unit.end)));
    let silent = 0;
    for (const sig of texts.slice(0, scan.embeds)) {
      const bag0 = countOf(sig);
      const block = !sig.startsWith(INLINE);
      if (!bag0.size) {
        if (block) silent += 1;
        continue;
      }
      let best: Unit | undefined;
      let score = 0.5;
      for (const [index, unit] of values.entries()) {
        if (taken.has(unit)) continue;
        const overlap = overlapOf(valueChars[index]!, new Map(bag0));
        if (overlap >= score) {
          score = overlap + Number.EPSILON;
          best = unit;
        }
      }
      if (best) taken.add(best);
      else if (block) silent += 1;
    }
    // A block of its own that says too little of itself to tell (a code block whose code is elsewhere) takes the
    // value blocks left in order; an embed inside a paragraph never does.
    silent += Math.max(0, scan.embeds - texts.length);
    // A divider ("---") is an embed that says nothing of itself: one in the span uses up one such embed first.
    silent -= units.filter((unit) => !unit.value && !charsOf(before.markdown.slice(unit.start, unit.end)).length).length;
    for (const unit of values) {
      if (silent <= 0) break;
      if (taken.has(unit) || isValueLine(before.markdown.slice(unit.start, unit.end))) continue;
      taken.add(unit);
      silent -= 1;
    }
    kept.push(...taken);
    // Every other unit (a line, a list item, a table row, a whole callout or tabs) takes its letters from what went,
    // best match first, so a neighbour's similar line is not taken as the remover's too.
    const left = new Map(bag);
    const rest = units.filter((unit) => !taken.has(unit)).map((unit) => ({ unit, share: shareOf(before.markdown.slice(unit.start, unit.end), new Map(bag)) }));
    for (const { unit } of rest.sort((x, y) => y.share - x.share)) {
      const text = before.markdown.slice(unit.start, unit.end);
      if (!charsOf(text).length) {
        // Marks alone; a value with no embed of the remover's is not theirs.
        if (!unit.value && evidenced(text, bag, scan.embeds)) kept.push(unit);
        continue;
      }
      const trial = new Map(left);
      if (shareOf(text, trial) < 0.6) continue;
      for (const [char, n] of trial) left.set(char, n);
      kept.push(unit);
    }
    // Side by side units that are all the remover's are one passage again.
    const mine = new Set(kept);
    const runs: { start: number; end: number; judged: boolean }[] = [];
    let open = false;
    for (const unit of units) {
      if (!mine.has(unit)) {
        open = false;
        continue;
      }
      if (open) runs[runs.length - 1]!.end = unit.end;
      else runs.push({ start: unit.start, end: unit.end, judged: true });
      open = true;
    }
    return runs;
  };
  for (const { start, end, judged } of found.flatMap((span) => spansOf(span.start, span.end))) {
    // Whole lines keep their line ends out of the passage; words keep their own spacing. Units already judged one by
    // one (a code block's code is no letters of what went) are not judged again as a whole.
    const markdown = before.markdown.slice(start, end);
    if (!markdown.trim() || (!judged && !evidenced(markdown, bag, scan.embeds)) || inserted.includes(markdown.trim())) continue;
    const whole = (start === 0 || before.markdown[start - 1] === '\n') && (end === before.markdown.length || before.markdown[end] === '\n');
    const chars = new Set(charsOf(markdown));
    let best: Group | undefined;
    let score = -1;
    for (const group of scan.groups) {
      const overlap = charsOf(group.text).filter((char) => chars.has(char)).length + (group.whole === whole ? 0.5 : 0);
      if (overlap > score) {
        score = overlap;
        best = group;
      }
    }
    // Whole lines inside a list, a table, a tab or a callout keep their place in that block (inline), so they go back
    // into it as an item, a row or a line of their own; whole top-level lines have only their place in the root.
    const place: RemovedPlace = best ? best.place : { inline: null, root: null };
    const plain = markdown.toLowerCase();
    const onIt: RemovedComment[] = [];
    for (const [id, span] of Object.entries(beforeAnchors)) {
      const quote = Array.isArray(span) && typeof span[3] === 'string' ? span[3] : '';
      if (!quote.trim() || afterAnchors[id]?.[3] === quote) continue;
      if (!plain.includes(quote.toLowerCase().trim())) continue;
      onIt.push({ id, quote, record: comments[id] ?? null });
    }
    const context = { before: before.markdown.slice(Math.max(0, start - CONTEXT_CHARS), start), after: before.markdown.slice(end, end + CONTEXT_CHARS) };
    const size = bytesOf(markdown);
    if (size > budget) {
      passages.push({ markdown: markdown.slice(0, Math.max(0, budget)), start, end, whole, place, comments: onIt, context, cut: true });
      break;
    }
    budget -= size;
    passages.push({ markdown, start, end, whole, place, comments: onIt, context });
  }
  return passages;
}

type BurstScan = { text: string; embeds: number; embedTexts: string[]; groups: Group[]; authors: Set<string>; unknown: boolean };

/** A run of removals by one principal, open until it settles. */
interface Burst {
  id: string;
  who: Remover;
  startedAt: number;
  lastAt: number;
  before: VersionContent;
  /** The note is past REMOVAL_SNAPSHOT_MAX: it is exported once, at the start, and passages come from the scan. */
  large: boolean;
  scan: BurstScan;
  blocks: Set<string>;
  typingNow: Set<string>;
  /** People typing there who are still to be told, once the words are really gone; and those already told. */
  tell: Set<string>;
  told: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  announceTimer: ReturnType<typeof setTimeout> | null;
}

export interface RemovalHooks {
  /** The note as it is now. */
  capture(): VersionContent;
  /** A version of the note as it was, saved before words someone else wrote are removed. */
  saveBefore(content: VersionContent, at: number): void;
  /** Tells principal, on their own sockets only. */
  tell(principal: string, event: RemovalBroadcast): void;
}

const mergeScan = (into: BurstScan, scan: Pick<Scan, 'text' | 'embeds' | 'embedTexts' | 'groups' | 'authors' | 'unknown'>) => {
  into.text += scan.text;
  into.embeds += scan.embeds;
  into.embedTexts.push(...scan.embedTexts);
  for (const group of scan.groups) {
    // One group per top-level block across the run: removing a list item's words, then the item, is one place.
    const had = into.groups.find((g) => g.key === group.key && g.topIndex >= 0);
    if (!had || group.topIndex < 0) {
      into.groups.push({ ...group });
      continue;
    }
    had.text += group.text;
    had.whole ||= group.whole;
    if (group.depth < had.depth) {
      had.depth = group.depth;
      had.place = group.place;
    }
  }
  into.groups.sort((a, b) => a.topIndex - b.topIndex);
  for (const author of scan.authors) into.authors.add(author);
  into.unknown ||= scan.unknown;
};

const bytesOfNote = (content: VersionContent) => bytesOf(content.markdown);

/** Passages from what a scan saw, without comparing the note before and after: a note past REMOVAL_SNAPSHOT_MAX. */
function passagesOfScan(scan: BurstScan): RemovedPassage[] {
  const passages: RemovedPassage[] = [];
  let budget = REMOVAL_PASSAGES_MAX;
  for (const group of scan.groups) {
    const markdown = group.text.trim();
    if (!markdown) continue;
    const base = { start: 0, end: 0, whole: group.whole, place: group.place, comments: [], context: { before: '', after: '' } };
    const size = bytesOf(markdown);
    if (size > budget) {
      passages.push({ ...base, markdown: markdown.slice(0, Math.max(0, budget)), cut: true });
      break;
    }
    budget -= size;
    passages.push({ ...base, markdown });
  }
  return passages;
}

/** The note's open runs of removals, one per principal, and how each becomes an event. */
export class Removals {
  readonly #bursts = new Map<string, Burst>();

  constructor(readonly log: RemovalLog, private readonly hooks: RemovalHooks, private readonly now: () => number = Date.now) {}

  /** A client frame from who is about to apply ds. */
  frame(who: Remover, doc: Y.Doc, ds: DeleteRanges): void {
    if (ds.clients.size === 0) return;
    const now = this.now();
    const scan = scanRemoval(doc, ds, who.id, this.log, now);
    if (!scan || scan.ownFresh) return;
    let burst = this.#bursts.get(who.id);
    if (burst) {
      const open = burst;
      if (now - open.lastAt > REMOVAL_SETTLE_MS || ![...scan.blocks].some((block) => open.blocks.has(block))) {
        this.settle(who.id);
        burst = undefined;
      }
    }
    if (!burst) {
      const before = this.hooks.capture();
      if (scan.others) this.hooks.saveBefore(before, now);
      burst = {
        id: crypto.randomUUID(), who, startedAt: now, lastAt: now, before, large: bytesOfNote(before) > REMOVAL_SNAPSHOT_MAX,
        scan: { text: '', embeds: 0, embedTexts: [], groups: [], authors: new Set(), unknown: false },
        blocks: new Set(), typingNow: new Set(), tell: new Set(), told: new Set(), timer: null, announceTimer: null,
      };
      this.#bursts.set(who.id, burst);
    }
    const open = burst;
    mergeScan(open.scan, scan);
    for (const block of scan.blocks) open.blocks.add(block);
    open.lastAt = now;
    for (const id of scan.typingNow) {
      if (open.typingNow.has(id)) continue;
      open.typingNow.add(id);
      open.tell.add(id);
    }
    if (open.tell.size) {
      // A note past REMOVAL_SNAPSHOT_MAX is not exported again to check: they are told at once.
      if (open.large) this.#announce(open, null);
      else open.announceTimer ??= setTimeout(() => this.#check(open), ANNOUNCE_MS);
    }
    if (open.timer) clearTimeout(open.timer);
    open.timer = setTimeout(() => this.settle(who.id), REMOVAL_SETTLE_MS);
  }

  /** ANNOUNCE_MS after a removal in someone's typing: tells them if words are really gone, else waits for more. */
  #check(open: Burst): void {
    open.announceTimer = null;
    if (this.#bursts.get(open.who.id) !== open || open.tell.size === 0) return;
    const passages = passagesOf(open.before, this.hooks.capture(), open.scan);
    if (passages.length) this.#announce(open, passages);
  }

  #announce(open: Burst, passages: RemovedPassage[] | null): void {
    const lines = passages ? linesOfPassages(passages) : linesOf(open.scan.groups);
    for (const principal of open.tell) {
      open.told.add(principal);
      this.hooks.tell(principal, { t: 'removal', id: open.id, by: open.who.id, name: open.who.name, kind: open.who.kind, typing: [principal], whole: lines > 0, lines });
    }
    open.tell.clear();
  }

  /** Whether principal has a run open. */
  open(principal: string): boolean {
    return this.#bursts.has(principal);
  }

  /** Settles the open run of principal: an event when words are gone, nothing when none are. */
  settle(principal: string): RemovalEvent | null {
    const burst = this.#bursts.get(principal);
    if (!burst) return null;
    this.#bursts.delete(principal);
    if (burst.timer) clearTimeout(burst.timer);
    if (burst.announceTimer) clearTimeout(burst.announceTimer);
    const event = this.#store(burst.id, burst.who, burst.startedAt, burst.before, burst.large ? null : this.hooks.capture(), burst.scan);
    if (event && burst.tell.size) this.#announce(burst, event.passages);
    for (const told of burst.told) this.hooks.tell(told, { t: 'removal-settled', id: burst.id, kept: event !== null });
    return event;
  }

  /** Settles the open run whose event id is id, if one is: Restore was pressed while it was still going. */
  settleById(id: string): void {
    for (const [principal, burst] of this.#bursts) if (burst.id === id) this.settle(principal);
  }

  /** Settles every open run (the last socket leaving, a restore, a push). */
  settleAll(): void {
    for (const principal of [...this.#bursts.keys()]) this.settle(principal);
  }

  /** One server write by who (an agent's push) as one act: what it removes is one event. run writes. */
  serverWrite<T>(who: Remover, doc: Y.Doc, origin: unknown, run: () => T): T {
    this.settleAll();
    const before = this.hooks.capture();
    const large = bytesOfNote(before) > REMOVAL_SNAPSHOT_MAX;
    const found: BurstScan & { others: boolean; any: boolean; typingNow: Set<string> } = {
      text: '', embeds: 0, embedTexts: [], groups: [], authors: new Set(), unknown: false, others: false, any: false, typingNow: new Set(),
    };
    const listen = (transaction: Y.Transaction) => {
      if (transaction.origin !== origin) return;
      const scan = scanTransaction(transaction, who.id, this.log, this.now());
      if (!scan) return;
      mergeScan(found, { ...scan, groups: [] });
      found.groups.push(...scan.groups);
      found.others ||= scan.others;
      for (const id of scan.typingNow) found.typingNow.add(id);
      found.any = true;
    };
    doc.on('afterTransaction', listen);
    let result: T;
    try {
      result = run();
    } finally {
      doc.off('afterTransaction', listen);
    }
    if (found.any) {
      const at = this.now();
      if (found.others) this.hooks.saveBefore(before, at);
      const id = crypto.randomUUID();
      const scan: BurstScan = large
        ? { ...found, groups: [{ key: id, topIndex: 0, whole: found.groups.length > 0, text: found.text, depth: 0, place: { inline: null, root: null } }] }
        : found;
      const event = this.#store(id, who, at, before, large ? null : this.hooks.capture(), scan);
      // Whoever was typing in what the write removed is told, as for a person's removal; the act is already whole.
      if (event) {
        const lines = linesOfPassages(event.passages);
        for (const principal of found.typingNow) {
          this.hooks.tell(principal, { t: 'removal', id, by: who.id, name: who.name, kind: who.kind, typing: [principal], whole: lines > 0, lines });
          this.hooks.tell(principal, { t: 'removal-settled', id, kept: true });
        }
      }
    }
    return result;
  }

  #store(id: string, who: Remover, at: number, before: VersionContent, after: VersionContent | null, scan: BurstScan): RemovalEvent | null {
    const passages = after ? passagesOf(before, after, scan) : passagesOfScan(scan);
    if (passages.length === 0) return null;
    const event: RemovalEvent = {
      id, at, by: who.id, byName: who.name, byKind: who.kind, authorIds: [...scan.authors],
      passages, restored: [], hasBefore: after !== null, title: before.title, before: after ? before.markdown : null,
    };
    this.log.insert(event);
    return event;
  }
}
