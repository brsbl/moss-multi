// The answers of pushes that changed a note, by the op id their client gave (A§17): a client that lost the answer
// (a timeout, a crash) sends the same request again under the same id and gets the stored answer back, so a push lands
// once and a suggestion is recorded once. Only an answer that changed something is stored; a refused push changed
// nothing, so its retry simply runs again. An id is the sender's own: another principal, or the same id with another
// request, is refused. Answers expire after OP_TTL_MS and a doc keeps the newest OPS_KEPT.
export const OP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const OPS_KEPT = 500;

export type OpLookup<T> = { kind: 'none' } | { kind: 'answer'; answer: T } | { kind: 'reused' };

export class OpAnswers<T> {
  constructor(private readonly sql: SqlStorage) {
    sql.exec('CREATE TABLE IF NOT EXISTS op_answers (op_id TEXT PRIMARY KEY, principal TEXT NOT NULL, fingerprint TEXT NOT NULL, answer TEXT NOT NULL, at INTEGER NOT NULL)');
  }

  /** The stored answer for `opId` when `principal` sent it with this `fingerprint`; `reused` for anyone or anything else. */
  get(opId: string, principal: string, fingerprint: string, now = Date.now()): OpLookup<T> {
    const [row] = this.sql.exec<{ principal: string; fingerprint: string; answer: string; at: number }>(
      'SELECT principal, fingerprint, answer, at FROM op_answers WHERE op_id = ?', opId).toArray();
    if (!row || row.at < now - OP_TTL_MS) return { kind: 'none' };
    if (row.principal !== principal || row.fingerprint !== fingerprint) return { kind: 'reused' };
    return { kind: 'answer', answer: JSON.parse(row.answer) as T };
  }

  /** Stores the answer in the caller's turn, with the change it answers; prunes expired and surplus answers. */
  put(opId: string, principal: string, fingerprint: string, answer: T, now = Date.now()): void {
    this.sql.exec('INSERT OR REPLACE INTO op_answers (op_id, principal, fingerprint, answer, at) VALUES (?, ?, ?, ?, ?)',
      opId, principal, fingerprint, JSON.stringify(answer), now);
    this.sql.exec('DELETE FROM op_answers WHERE at < ?', now - OP_TTL_MS);
    this.sql.exec('DELETE FROM op_answers WHERE op_id NOT IN (SELECT op_id FROM op_answers ORDER BY at DESC LIMIT ?)', OPS_KEPT);
  }
}
