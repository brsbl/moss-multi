// The answers of requests sent under an op id (A§17): a client that lost the answer (a timeout, a crash) sends the
// same request again under the same id and gets the stored answer back, so a push lands once and a suggestion is
// recorded once. Every success is stored, one that changed nothing too; a refusal changed nothing, so its retry simply
// runs again. An id is tied to its sender and its exact request: another principal, or the same id with another
// request, is refused. An answer is kept in pieces, so no size of it outgrows a row. Answers go after OP_TTL_MS, or past
// the newest OPS_KEPT; the id stays known as used for OP_SPENT_TTL_MS after, and is answered as done, never run again.
export const OP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const OPS_KEPT = 500;
export const OP_SPENT_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const PIECE_CHARS = 256 * 1024;

export type OpLookup<T> = { kind: 'none' } | { kind: 'answer'; answer: T } | { kind: 'done' } | { kind: 'reused' };

export class OpAnswers<T> {
  constructor(private readonly sql: SqlStorage) {
    // pieces: how many pieces the answer has; -1 once it has gone and only the id is kept.
    sql.exec('CREATE TABLE IF NOT EXISTS op_requests (op_id TEXT PRIMARY KEY, principal TEXT NOT NULL, fingerprint TEXT NOT NULL, pieces INTEGER NOT NULL, at INTEGER NOT NULL)');
    sql.exec('CREATE INDEX IF NOT EXISTS op_requests_at ON op_requests (at)');
    sql.exec('CREATE INDEX IF NOT EXISTS op_requests_kept ON op_requests (at) WHERE pieces >= 0');
    sql.exec('CREATE TABLE IF NOT EXISTS op_answer_pieces (op_id TEXT NOT NULL, idx INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (op_id, idx))');
  }

  /** The stored answer for `opId` when `principal` sent it with this `fingerprint`; `done` once only the id is kept. */
  get(opId: string, principal: string, fingerprint: string, now = Date.now()): OpLookup<T> {
    const [row] = this.sql.exec<{ principal: string; fingerprint: string; pieces: number; at: number }>(
      'SELECT principal, fingerprint, pieces, at FROM op_requests WHERE op_id = ?', opId).toArray();
    if (!row || row.at < now - OP_SPENT_TTL_MS) return { kind: 'none' };
    if (row.principal !== principal || row.fingerprint !== fingerprint) return { kind: 'reused' };
    if (row.pieces < 0 || row.at < now - OP_TTL_MS) return { kind: 'done' };
    const pieces = this.sql.exec<{ data: string }>('SELECT data FROM op_answer_pieces WHERE op_id = ? ORDER BY idx', opId).toArray();
    if (pieces.length !== row.pieces) return { kind: 'done' };
    return { kind: 'answer', answer: JSON.parse(pieces.map((p) => p.data).join('')) as T };
  }

  /** Stores the answer in the caller's turn, with the change it answers; old answers go by their index. */
  put(opId: string, principal: string, fingerprint: string, answer: T, now = Date.now()): void {
    const text = JSON.stringify(answer);
    const count = Math.max(1, Math.ceil(text.length / PIECE_CHARS));
    this.sql.exec('DELETE FROM op_answer_pieces WHERE op_id = ?', opId);
    for (let i = 0; i < count; i++) this.sql.exec('INSERT INTO op_answer_pieces (op_id, idx, data) VALUES (?, ?, ?)', opId, i, text.slice(i * PIECE_CHARS, (i + 1) * PIECE_CHARS));
    this.sql.exec('INSERT OR REPLACE INTO op_requests (op_id, principal, fingerprint, pieces, at) VALUES (?, ?, ?, ?, ?)', opId, principal, fingerprint, count, now);
    this.#prune(now);
  }

  #prune(now: number): void {
    // Answers past their time, or past the newest OPS_KEPT, go; their ids stay as spent.
    const [edge] = this.sql.exec<{ at: number }>('SELECT at FROM op_requests WHERE pieces >= 0 ORDER BY at DESC LIMIT 1 OFFSET ?', OPS_KEPT).toArray();
    const before = Math.max(now - OP_TTL_MS, edge ? edge.at + 1 : -Infinity);
    const gone = this.sql.exec<{ op_id: string }>('SELECT op_id FROM op_requests WHERE pieces >= 0 AND at < ?', before).toArray();
    for (const { op_id } of gone) {
      this.sql.exec('DELETE FROM op_answer_pieces WHERE op_id = ?', op_id);
      this.sql.exec('UPDATE op_requests SET pieces = -1 WHERE op_id = ?', op_id);
    }
    this.sql.exec('DELETE FROM op_requests WHERE at < ?', now - OP_SPENT_TTL_MS);
  }
}
