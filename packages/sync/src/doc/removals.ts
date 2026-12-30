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

  constructor(private readonly sql: SqlStorage, private readonly bounds: () => RemovalBounds = () => REMOVAL_BOUNDS) {
    sql.exec('CREATE TABLE IF NOT EXISTS writers (client INTEGER PRIMARY KEY, principal TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS removals (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL, '
      + 'by_name TEXT NOT NULL, by_kind TEXT NOT NULL, author_ids TEXT NOT NULL, passages TEXT NOT NULL, restored TEXT NOT NULL, '
      + 'title TEXT NOT NULL, before TEXT, bytes INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS history_seen (principal TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS history_changed (principal TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    for (const row of sql.exec<{ client: number; principal: string }>('SELECT client, principal FROM writers').toArray()) {
      this.#writers.set(Number(row.client), row.principal);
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

  /** A passage of the event id was restored; false when there is no such event or passage. */
  restored(id: string, restore: RemovalRestore): boolean {
    const event = this.get(id);
    if (!event || !Number.isInteger(restore.passage) || restore.passage < 0 || restore.passage >= event.passages.length) return false;
    this.sql.exec('UPDATE removals SET restored = ? WHERE id = ?', JSON.stringify([...event.restored, restore]), id);
    return true;
  }

  /** principal changed the note at at; written at most once every few seconds per person. */
  changed(principal: string, at: number): void {
    // Always the latest time: a throttled, older time could fall before someone's seen time and hide the change.
    this.sql.exec('INSERT OR REPLACE INTO history_changed (principal, at) VALUES (?, ?)', principal, at);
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
    const [row] = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM history_changed WHERE principal != ? AND at > ?', principal, since).toArray();
    return Number(row?.n ?? 0) > 0;
  }
}

/** One stretch of removed content inside one top-level block. */
export interface Group {
  topIndex: number;
  whole: boolean;
  /** The removed characters in it. */
  text: string;
  /** The block's characters before the write, when it is a text block: all of them gone is a line emptied. */
  size?: number;
  place: RemovedPlace;
}

/** The characters a block holds, counting what this write deleted too (a deleted item still has its content). */
function charsIn(type: Y.AbstractType<unknown>): number {
  let count = 0;
  for (let item = type._start; item; item = item.right) {
    if (item.content instanceof Y.ContentString) count += item.content.str.length;
    else if (item.content instanceof Y.ContentType) count += charsIn(item.content.type);
  }
  return count;
}

/** Lines a scan removes whole or empties, for the message's noun ("this line", "these lines"). */
export const linesOf = (groups: Group[]): number => groups.filter((group) => group.whole || (group.size !== undefined && group.size > 0 && group.text.length >= group.size)).length;

/** What one write removes from the note. */
export interface Scan {
  /** Every removed character. */
  text: string;
  embeds: number;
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
  text: '', embeds: 0, authors: new Set(), unknown: false, ownFresh, others: false, typingNow: new Set(), blocks: new Set(), groups: [],
});

/**
 * What a delete set removes from doc that is still there: words, embeds, their writers and places. Read-only, so no
 * struct is split: safe before the write applies. Null when it removes nothing in the body.
 */
export function scanRemoval(doc: Y.Doc, ds: DeleteRanges, remover: string, log: RemovalLog, now: number): Scan | null {
  const root = doc.get('root', Y.XmlText) as unknown as Y.AbstractType<unknown>;
  const scan = emptyScan(true);
  const groups = new Map<string, Group & { firstAt: number }>();
  let any = false;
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
        const content = struct.content;
        const top = topOf(struct, root);
        if (!top) continue;
        let text = '';
        const embed = isEmbed(content);
        if (content instanceof Y.ContentString) text = content.str.slice(from, to);
        else if (!(content instanceof Y.ContentType) && !embed) continue;
        any = true;
        const writer = log.writerOf(struct.id.client);
        if (writer) scan.authors.add(writer);
        else scan.unknown = true;
        if (writer && writer !== remover) scan.others = true;
        const typed = log.typedAt(struct.id.client, struct.id.clock + from);
        if ((text || embed) && (writer !== remover || typed === null || now - typed > OWN_TYPING_MS)) scan.ownFresh = false;
        if (writer && writer !== remover && typed !== null && now - typed <= TYPING_NOW_MS && text) scan.typingNow.add(writer);
        if (embed) scan.embeds += 1;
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
          const block = top.content instanceof Y.ContentType ? charsIn(top.content.type) : undefined;
          group = { topIndex, whole, text: '', firstAt: Infinity, place: { inline: null, root: relJSON(root, topIndex) }, ...(typeof block === 'number' ? { size: block } : {}) };
          groups.set(key, group);
        }
        if (inside) {
          // The earliest removed point in the block is where its words go back.
          const at = indexIn(parent, struct, from);
          if (at < group.firstAt) {
            group.firstAt = at;
            group.place = { ...group.place, inline: relJSON(parent, at) };
          }
        }
        if (text) group.text += text;
      }
    }
  }
  if (!any) return null;
  for (const group of groups.values()) {
    scan.text += group.text;
    scan.groups.push({ topIndex: group.topIndex, whole: group.whole, text: group.text, place: group.place, ...(group.size !== undefined ? { size: group.size } : {}) });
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
    else if (isEmbed(content)) scan.embeds += 1;
    else if (!(content instanceof Y.ContentType)) return;
    any = true;
    const writer = log.writerOf(struct.id.client);
    if (writer) scan.authors.add(writer);
    else scan.unknown = true;
    if (writer && writer !== remover) scan.others = true;
    const typed = log.typedAt(struct.id.client, struct.id.clock);
    if (writer && writer !== remover && typed !== null && now - typed <= TYPING_NOW_MS && content instanceof Y.ContentString) scan.typingNow.add(writer);
    if (top && content instanceof Y.ContentType && top === struct) scan.groups.push({ topIndex: -1, whole: true, text: '', place: { inline: null, root: null } });
  });
  return any ? scan : null;
}

/** Whether a passage's letters are what the removals took (at least 60% of them), or an embed the removals took. */
function evidenced(markdown: string, removed: Map<string, number>, embeds: number): boolean {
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
export function passagesOf(before: VersionContent, after: VersionContent, scan: { text: string; embeds: number; groups: Group[] }): RemovedPassage[] {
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
  for (const { start: rawStart, end: rawEnd } of found) {
    // Whole lines keep their line ends out of the passage; words keep their own spacing.
    let start = rawStart;
    let end = rawEnd;
    while (start < end && before.markdown[start] === '\n') start += 1;
    while (end > start && before.markdown[end - 1] === '\n') end -= 1;
    const markdown = before.markdown.slice(start, end);
    if (!markdown.trim() || !evidenced(markdown, bag, scan.embeds) || inserted.includes(markdown.trim())) continue;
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
    const place: RemovedPlace = best ? (whole ? { inline: null, root: best.place.root } : best.place) : { inline: null, root: null };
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

type BurstScan = { text: string; embeds: number; groups: Group[]; authors: Set<string>; unknown: boolean };

/** A run of removals by one principal, open until it settles. */
interface Burst {
  id: string;
  who: Remover;
  startedAt: number;
  lastAt: number;
  before: VersionContent;
  scan: BurstScan;
  blocks: Set<string>;
  typingNow: Set<string>;
  announced: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}


export interface RemovalHooks {
  /** The note as it is now. */
  capture(): VersionContent;
  /** A version of the note as it was, saved before words someone else wrote are removed. */
  saveBefore(content: VersionContent, at: number): void;
  /** Tells every socket of the note. */
  broadcast(event: RemovalBroadcast): void;
}

const mergeScan = (into: BurstScan, scan: Scan) => {
  into.text += scan.text;
  into.embeds += scan.embeds;
  into.groups.push(...scan.groups);
  into.groups.sort((a, b) => a.topIndex - b.topIndex);
  for (const author of scan.authors) into.authors.add(author);
  into.unknown ||= scan.unknown;
};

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
        id: crypto.randomUUID(), who, startedAt: now, lastAt: now, before,
        scan: { text: '', embeds: 0, groups: [], authors: new Set(), unknown: false },
        blocks: new Set(), typingNow: new Set(), announced: false, timer: null,
      };
      this.#bursts.set(who.id, burst);
    }
    const open = burst;
    mergeScan(open.scan, scan);
    for (const block of scan.blocks) open.blocks.add(block);
    open.lastAt = now;
    const fresh = [...scan.typingNow].filter((id) => !open.typingNow.has(id));
    for (const id of fresh) open.typingNow.add(id);
    if (fresh.length) {
      open.announced = true;
      this.hooks.broadcast({
        t: 'removal', id: open.id, by: who.id, name: who.name, kind: who.kind, typing: fresh,
        whole: linesOf(scan.groups) > 0, lines: linesOf(scan.groups),
      });
    }
    if (open.timer) clearTimeout(open.timer);
    open.timer = setTimeout(() => this.settle(who.id), REMOVAL_SETTLE_MS);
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
    const event = this.#store(burst.id, burst.who, burst.startedAt, burst.before, this.hooks.capture(), burst.scan);
    if (burst.announced) this.hooks.broadcast({ t: 'removal-settled', id: burst.id, kept: event !== null });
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
    const found: BurstScan & { others: boolean; any: boolean; typingNow: Set<string>; whole: boolean; lines: number } = {
      text: '', embeds: 0, groups: [], authors: new Set(), unknown: false, others: false, any: false, typingNow: new Set(), whole: false, lines: 0,
    };
    const listen = (transaction: Y.Transaction) => {
      if (transaction.origin !== origin) return;
      const scan = scanTransaction(transaction, who.id, this.log, this.now());
      if (!scan) return;
      found.whole ||= scan.groups.length > 0;
      found.lines += scan.groups.length;
      mergeScan(found, { ...scan, groups: [] });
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
      const event = this.#store(id, who, at, before, this.hooks.capture(), found);
      // Whoever was typing in what the write removed is told, as for a person's removal; the act is already whole.
      if (event && found.typingNow.size) {
        this.hooks.broadcast({ t: 'removal', id, by: who.id, name: who.name, kind: who.kind, typing: [...found.typingNow], whole: found.whole, lines: found.lines });
        this.hooks.broadcast({ t: 'removal-settled', id, kept: true });
      }
    }
    return result;
  }

  #store(id: string, who: Remover, at: number, before: VersionContent, after: VersionContent, scan: BurstScan): RemovalEvent | null {
    const passages = passagesOf(before, after, scan);
    if (passages.length === 0) return null;
    const event: RemovalEvent = {
      id, at, by: who.id, byName: who.name, byKind: who.kind, authorIds: [...scan.authors],
      passages, restored: [], hasBefore: true, title: before.title, before: before.markdown,
    };
    this.log.insert(event);
    return event;
  }
}
