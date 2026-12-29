// An outdated tab's text (T9.57). A bundle from before the keep rule would merge on published Yjs and could drop
// words the server kept, so it may not write. Instead of refusing it at the door, the Worker hands it to the DocDO,
// which asks for what it holds (sync step 1), takes its answer without applying it, keeps the text the note lacks for
// that person, and closes it as outdated. The person's next up-to-date tab on the note is offered the text back in
// the existing Recover unsaved text card.
import * as Y from 'yjs';

/** The most text kept per person per note: a tab holds what its person typed since its last ack, rarely much. */
export const HANDBACK_MAX_CHARS = 200_000;
/** Text handed back waits this long for the person's next tab. */
export const HANDBACK_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The text in `update` that `doc` does not hold, as runs: a run continues while each piece follows the one before it
 * (same client, its origin the previous piece's last character), as typing in one block does.
 */
export function textMissing(doc: Y.Doc, update: Uint8Array): string[] {
  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try {
    decoded = Y.decodeUpdate(update);
  } catch {
    return [];
  }
  const runs: string[] = [];
  let last: { client: number; end: number } | null = null;
  let chars = 0;
  for (const struct of decoded.structs) {
    if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentString)) continue;
    const held = Y.getState(doc.store, struct.id.client);
    const skip = Math.max(0, held - struct.id.clock);
    if (skip >= struct.length) continue;
    const text = struct.content.str.slice(skip);
    const follows = last !== null && skip === 0 && struct.origin !== null && struct.origin.client === last.client && struct.origin.clock === last.end - 1;
    if (follows && runs.length) runs[runs.length - 1] += text;
    else runs.push(text);
    last = { client: struct.id.client, end: struct.id.clock + struct.length };
    chars += text.length;
    if (chars >= HANDBACK_MAX_CHARS) break;
  }
  return runs.map((run) => run.trim()).filter(Boolean);
}

export class Handbacks {
  constructor(private readonly sql: SqlStorage) {
    sql.exec('CREATE TABLE IF NOT EXISTS keep_handback (principal TEXT PRIMARY KEY, blocks TEXT NOT NULL, at INTEGER NOT NULL)');
  }

  put(principal: string, blocks: string[], now: number): void {
    if (!blocks.length) return;
    const held = this.#held(principal, now);
    let total = 0;
    const kept = [...held, ...blocks].filter((block) => (total += block.length) <= HANDBACK_MAX_CHARS);
    this.sql.exec(
      'INSERT INTO keep_handback (principal, blocks, at) VALUES (?, ?, ?) ON CONFLICT(principal) DO UPDATE SET blocks = excluded.blocks, at = excluded.at',
      principal, JSON.stringify(kept), now,
    );
  }

  #held(principal: string, now: number): string[] {
    const row = this.sql.exec<{ blocks: string; at: number }>('SELECT blocks, at FROM keep_handback WHERE principal = ?', principal).toArray()[0];
    if (!row || now - Number(row.at) > HANDBACK_TTL_MS) return [];
    try {
      const blocks = JSON.parse(row.blocks) as unknown;
      return Array.isArray(blocks) ? blocks.filter((block): block is string => typeof block === 'string') : [];
    } catch {
      return [];
    }
  }

  /** The text waiting for `principal`, once: it is removed as it is offered. */
  take(principal: string, now: number): string[] {
    const blocks = this.#held(principal, now);
    this.sql.exec('DELETE FROM keep_handback WHERE principal = ?', principal);
    return blocks;
  }
}
