// An agent's write against a person's concurrent words (T9.57). A direct push, a sync, an accepted suggestion or a
// restore names only what the server held when it ran, so a block a person kept typing in is never removed by it.
// What is left is the same words: an agent rewrote text a person was editing at the same time. Then the person's
// words stay and the agent's change in that block is taken back, and the agent is told on its next push that the
// edit was not placed (it lands in the file's .rej, as a failed hunk does).
//
// A person's piece is concurrent with an agent write when it was typed against text the write deleted: its left
// neighbour is one of the deleted characters (nobody who has seen a delete types after a deleted character), or, while
// the window had not confirmed the write (receipts, keep-room.ts), it sits beside what the write changed, or only
// spaces apart from it: a word typed after "beta " clashes with a write that rewrote "beta".
import * as Y from 'yjs';

type Ranges = [client: number, clock: number, len: number][];

interface WriteRow {
  seq: number;
  principal: string;
  deleted: Ranges;
  inserted: Ranges;
}

/** The text of the hunk an agent is told was not placed: kept short. */
const HUNK_MAX_CHARS = 2000;
/** The most notices kept per agent. */
const NOTICES_MAX = 50;

const has = (ranges: Ranges, id: Y.ID | null): boolean =>
  !!id && ranges.some(([client, clock, len]) => client === id.client && id.clock >= clock && id.clock < clock + len);

function deleteSetOf(ranges: Ranges): ReturnType<typeof Y.createDeleteSet> {
  const ds = Y.createDeleteSet();
  for (const [client, clock, len] of [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const list = ds.clients.get(client) ?? [];
    list.push({ clock, len } as never);
    ds.clients.set(client, list);
  }
  return ds;
}

type Step = 'left' | 'right';

/** An inline element inside a line (a link), read through as part of the line's text. */
const inline = (type: unknown): type is Y.XmlText => type instanceof Y.XmlText && /link/i.test(String(type.getAttribute('__type')));

/** The next item in the line's text, out of a link to its line; null at the line's edge. */
function nextOf(from: Y.Item, step: Step): Y.Item | null {
  let at = from[step];
  let parent = from.parent as Y.AbstractType<unknown>;
  while (!at) {
    if (!inline(parent) || !parent._item) return null;
    at = parent._item[step];
    parent = parent._item.parent as Y.AbstractType<unknown>;
  }
  return at;
}

/** The first item met entering a link going this way, or null when it is empty. */
function edgeOf(type: Y.XmlText, step: Step): Y.Item | null {
  let at = type._start;
  if (step === 'left') while (at?.right) at = at.right;
  return at;
}

/**
 * Whether the item, a person's piece, sits against a change: the word it touches, or the next word only spaces away,
 * holds a character the write changed, before or after the piece, across a format or link boundary. Deleted pieces
 * nobody here changed, format marks and a text node's properties are stepped over; a link is read through.
 */
function besideChange(item: Y.Item, changed: (item: Y.Item) => boolean): boolean {
  for (const step of ['left', 'right'] as const) {
    // 'gap': the spaces between the piece and the next word; 'word': inside that word.
    let state: 'gap' | 'word' = 'gap';
    let at = nextOf(item, step);
    walk: while (at) {
      if (changed(at)) return true;
      const content = at.content;
      if (!at.deleted && content instanceof Y.ContentType && inline(content.type)) {
        at = edgeOf(content.type, step) ?? nextOf(at, step);
        continue;
      }
      const mark = content instanceof Y.ContentFormat || (content instanceof Y.ContentType && content.type instanceof Y.Map);
      if (at.deleted || mark) {
        at = nextOf(at, step);
        continue;
      }
      if (!(content instanceof Y.ContentString)) break;
      const text = step === 'left' ? [...content.str].reverse() : [...content.str];
      for (const char of text) {
        const space = char.trim() === '';
        if (state === 'gap' && !space) state = 'word';
        else if (state === 'word' && space) break walk;
      }
      at = nextOf(at, step);
    }
  }
  return false;
}

/** The block (a text type directly in the note's root, or in a list or table) that holds `item`. */
function blockOf(item: Y.Item): Y.XmlText | null {
  let type: unknown = item.parent;
  while (type instanceof Y.AbstractType && type._item) {
    const parent: unknown = type._item.parent;
    if (type instanceof Y.XmlText && !(parent instanceof Y.XmlText && parent._item)) return type;
    type = parent;
  }
  return type instanceof Y.XmlText ? type : null;
}

export class AgentWrites {
  readonly #sql: SqlStorage;
  #rows: WriteRow[];

  constructor(sql: SqlStorage, private readonly doc: Y.Doc) {
    this.#sql = sql;
    sql.exec('CREATE TABLE IF NOT EXISTS keep_agent_writes (seq INTEGER PRIMARY KEY, principal TEXT NOT NULL, deleted TEXT NOT NULL, inserted TEXT NOT NULL, at INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS keep_agent_notices (id INTEGER PRIMARY KEY AUTOINCREMENT, principal TEXT NOT NULL, hunk TEXT NOT NULL, at INTEGER NOT NULL)');
    this.#rows = sql.exec<{ seq: number; principal: string; deleted: string; inserted: string }>('SELECT seq, principal, deleted, inserted FROM keep_agent_writes ORDER BY seq').toArray()
      .map((row) => ({ seq: Number(row.seq), principal: row.principal, deleted: JSON.parse(row.deleted) as Ranges, inserted: JSON.parse(row.inserted) as Ranges }));
  }

  /** The doc's gcFilter: what an agent write deleted keeps its text until every window has confirmed the write. */
  protects(item: Y.Item): boolean {
    return this.#rows.some((row) => has(row.deleted, item.id));
  }

  /** Inside the agent's transaction, before its cleanup collects what it deleted. */
  hold(transaction: Y.Transaction): void {
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
      if (struct instanceof Y.Item) struct.keep = true;
    });
  }

  /** What a transaction deleted and inserted, as id ranges. */
  rangesOf(transaction: Y.Transaction): { deleted: Ranges; inserted: Ranges } {
    const deleted: Ranges = [];
    for (const [client, list] of transaction.deleteSet.clients) for (const { clock, len } of list) deleted.push([client, clock, len]);
    const inserted: Ranges = [];
    for (const [client, after] of transaction.afterState) {
      const before = transaction.beforeState.get(client) ?? 0;
      if (after > before) inserted.push([client, before, after - before]);
    }
    return { deleted, inserted };
  }

  /** A stored agent write at position `seq`. */
  recorded(transaction: Y.Transaction, principal: string, seq: number, now: number): void {
    const { deleted, inserted } = this.rangesOf(transaction);
    if (!deleted.length && !inserted.length) return;
    this.#sql.exec('INSERT OR REPLACE INTO keep_agent_writes (seq, principal, deleted, inserted, at) VALUES (?, ?, ?, ?, ?)', seq, principal, JSON.stringify(deleted), JSON.stringify(inserted), now);
    this.#rows.push({ seq, principal, deleted, inserted });
  }

  /**
   * The blocks where `transaction`, an agent's write from a base text it pulled, deleted the neighbours of words a
   * person typed that the base did not hold: the person's words survive the write, the agent's change beside them
   * would garble them. `server` is the server's own client id (its writes are nobody's typing).
   */
  unseenBy(transaction: Y.Transaction, base: string, server: number): Set<Y.XmlText> {
    const blocks = new Set<Y.XmlText>();
    const deleted = transaction.deleteSet;
    const isGone = (id: Y.ID | null) => !!id && (deleted.clients.get(id.client) ?? []).some(({ clock, len }) => id.clock >= clock && id.clock < clock + len);
    const seen = new Set<Y.XmlText>();
    // Read, never split: this runs after the transaction's cleanup.
    const touched: Y.Item[] = [];
    for (const [client, list] of deleted.clients) {
      const structs = this.doc.store.clients.get(client) ?? [];
      for (const { clock, len } of list) {
        if (!structs.length || clock >= Y.getState(this.doc.store, client)) continue;
        for (let i = Y.findIndexSS(structs as never, clock); i < structs.length && structs[i]!.id.clock < clock + len; i += 1) {
          const struct = structs[i];
          if (struct instanceof Y.Item) touched.push(struct);
        }
      }
    }
    for (const struct of touched) {
      const block = blockOf(struct);
      if (!block || seen.has(block)) continue;
      seen.add(block);
      const walk = (type: { _start: Y.Item | null }) => {
        for (let item = type._start; item; item = item.right) {
          if (item.content instanceof Y.ContentType) walk(item.content.type as unknown as { _start: Y.Item | null });
          if (item.deleted || item.id.client === server || !(item.content instanceof Y.ContentString)) continue;
          if ((transaction.beforeState.get(item.id.client) ?? 0) <= item.id.clock) continue;
          const changed = (at: Y.Item) => isGone(at.id) || (transaction.beforeState.get(at.id.client) ?? 0) <= at.id.clock;
          if (!isGone(item.origin) && !isGone(item.rightOrigin) && !besideChange(item, changed)) continue;
          const words = item.content.str.trim();
          if (words && !base.includes(words)) blocks.add(block);
        }
      };
      walk(block);
    }
    return blocks;
  }

  get newest(): number {
    return this.#rows.length ? this.#rows[this.#rows.length - 1]!.seq : 0;
  }

  /**
   * The agent writes a person's transaction typed against, each with the blocks it clashed in. `seen` is the
   * person's window's confirmed position (0 when unknown).
   */
  clashes(transaction: Y.Transaction, seen: number): Map<WriteRow, Set<Y.XmlText>> {
    const out = new Map<WriteRow, Set<Y.XmlText>>();
    if (!this.#rows.length) return out;
    for (const [client, after] of transaction.afterState) {
      const before = transaction.beforeState.get(client) ?? 0;
      if (after <= before) continue;
      const structs = this.doc.store.clients.get(client) ?? [];
      for (let i = Y.findIndexSS(structs as never, before); i < structs.length; i += 1) {
        const struct = structs[i];
        if (!(struct instanceof Y.Item) || struct.deleted) continue;
        for (const row of this.#rows) {
          if (row.seq <= seen && !has(row.deleted, struct.origin)) continue;
          // Not confirmed: typed against the text as it was, beside what the write changed (or only spaces apart).
          const changed = (at: Y.Item) => has(row.deleted, at.id) || has(row.inserted, at.id);
          if (!has(row.deleted, struct.origin) && !has(row.deleted, struct.rightOrigin) && !besideChange(struct, changed)) continue;
          const block = blockOf(struct);
          if (!block) continue;
          const blocks = out.get(row) ?? new Set();
          blocks.add(block);
          out.set(row, blocks);
        }
      }
    }
    return out;
  }

  /**
   * Takes the agent's change in `block` back (its insertions removed, its deletions restored), as an undo scoped to
   * that block, and stores the notice its next push returns. The person's words are left as they are.
   */
  rollBack(row: WriteRow, block: Y.XmlText, now: number): void {
    let wrote = '';
    const walk = (type: { _start: Y.Item | null }) => {
      for (let item = type._start; item; item = item.right) {
        if (!item.deleted && item.content instanceof Y.ContentString && has(row.inserted, item.id)) wrote += item.content.str;
        if (item.content instanceof Y.ContentType) walk(item.content.type as unknown as { _start: Y.Item | null });
      }
    };
    walk(block);
    const before = block.toString();
    const undo = new Y.UndoManager(block, { trackedOrigins: new Set(), captureTimeout: 0 });
    try {
      undo.undoStack.push({ insertions: deleteSetOf(row.inserted), deletions: deleteSetOf(row.deleted), meta: new Map() } as never);
      undo.undo();
    } finally {
      undo.destroy();
    }
    const plain = (xml: string) => xml.replace(/<[^<>]*>/g, '');
    const hunk = `@@ not placed: someone was editing these words at the same time; theirs were kept @@\n-${plain(before).slice(0, HUNK_MAX_CHARS)}\n+${wrote.slice(0, HUNK_MAX_CHARS)}\n`;
    this.#sql.exec('INSERT INTO keep_agent_notices (principal, hunk, at) VALUES (?, ?, ?)', row.principal, hunk, now);
    this.#sql.exec('DELETE FROM keep_agent_notices WHERE principal = ? AND id NOT IN (SELECT id FROM keep_agent_notices WHERE principal = ? ORDER BY id DESC LIMIT ?)', row.principal, row.principal, NOTICES_MAX);
  }

  /** The notices waiting for an agent, once. */
  notices(principal: string): string[] {
    const rows = this.#sql.exec<{ hunk: string }>('SELECT hunk FROM keep_agent_notices WHERE principal = ? ORDER BY id', principal).toArray();
    this.#sql.exec('DELETE FROM keep_agent_notices WHERE principal = ?', principal);
    return rows.map((row) => row.hunk);
  }

  /** Writes every window has confirmed go: nothing concurrent with them can still arrive. */
  settle(floor: number): void {
    if (!this.#rows.some((row) => row.seq <= floor)) return;
    this.#sql.exec('DELETE FROM keep_agent_writes WHERE seq <= ?', floor);
    this.#rows = this.#rows.filter((row) => row.seq > floor);
  }
}
