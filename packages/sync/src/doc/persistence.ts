// DocDO persistence (A§5.1): every update is its own yupdates row; compaction re-encodes the live doc, which keeps
// item identity, into ystate chunks under the 2 MB row cap; meta holds flags and stateBytes; revocations are
// durable so a woken DO already knows them.
import * as Y from 'yjs';
import { digest as sha256 } from 'lib0/hash/sha256';
import type { DeleteSet } from './admission.ts';
import { encodeOldFormState } from '../keep-rule.ts';

/** The origin of everything replayed from storage; it is never persisted again. */
export const PERSISTENCE = 'persistence';

export const COMPACT_MAX_ROWS = 500;
export const COMPACT_MAX_BYTES = 1024 * 1024;
export const STATE_CHUNK_BYTES = 1.5 * 1024 * 1024;

export type RevocationKind = 'token' | 'session' | 'principal';
/** Each revoked id with when it was revoked (epoch ms). */
export type Revoked = Record<RevocationKind, Map<string, number>>;

/** workerd binds BLOBs from an ArrayBuffer of exactly the value's bytes. */
function blob(bytes: Uint8Array): ArrayBuffer {
  const whole = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
  return (whole ? bytes.buffer : bytes.slice().buffer) as ArrayBuffer;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** meta key: set once the note has had its first edit under the keep rule; from then it is stored in the new form. */
export const KEEP_FORM = 'keep-form';
/** meta keys of the old-form copy's fingerprint at its last rebuild: the hash of its state chunks, its last log row. */
const OLD_HASH = 'old-copy-hash';
const OLD_SEQ = 'old-copy-seq';
/** meta key: the old-form copy is behind the new form (a revived block); it is rebuilt before anything else reads it. */
const OLD_STALE = 'old-copy-stale';

const hashOf = (bytes: Uint8Array): string => {
  let hex = '';
  for (const byte of sha256(bytes)) hex += byte.toString(16).padStart(2, '0');
  return hex;
};

/**
 * The note's rows (A§5.1). Until its first edit under the keep rule a note is stored as the earlier build stored it:
 * `ystate` and `yupdates`. From that edit on (T9.57) the note lives in `kstate` and `kupdates`, the new form, which
 * only this build reads correctly, and every write also keeps `ystate` and `yupdates` as an old-form copy derived from
 * it in the same durable write: what the earlier build opens as it is, with every kept word as ordinary text. Nothing
 * edits the copy; it is an output. If the earlier build has written the copy since (the note was served by it), the new
 * form no longer holds the note and is set aside: the note reads the copy and switches again at its next edit.
 */
export class DocStore {
  private readonly sql: SqlStorage;
  private rows = 0;
  private bytes = 0;
  #oversized = false;
  #switched = false;
  /** The old-form copy's last log row, as the new form's rows record it. */
  #oldSeq = 0;
  #oldStale = false;
  /** The newest new-form row's seq: the server's position in the note's stream of writes (receipts, T9.57). */
  lastSeq = 0;
  /** The encoded doc state: exact at load and at each compaction, plus each update's bytes in between. */
  stateBytes = 0;
  /** Runs after each compaction, which re-encodes the doc anyway: the suggestion share is measured afresh there. */
  onCompacted: (() => void) | null = null;
  readonly revoked: Revoked = { token: new Map(), session: new Map(), principal: new Map() };

  constructor(private readonly storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS yupdates (seq INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS ystate (idx INTEGER PRIMARY KEY, data BLOB NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS revocations (kind TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (kind, id))',
    );
    this.sql.exec('CREATE TABLE IF NOT EXISTS kupdates (seq INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB NOT NULL, old_seq INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS kstate (idx INTEGER PRIMARY KEY, data BLOB NOT NULL)');
    this.#switched = this.meta(KEEP_FORM) !== null;
  }

  /**
   * A note this build creates has nothing stored in the earlier form to keep a version of: it starts in the new form.
   * Call it after load; it does nothing for a note with any row.
   */
  startFresh(): void {
    if (this.#switched) return;
    const any = this.sql.exec('SELECT 1 FROM ystate LIMIT 1').toArray().length + this.sql.exec('SELECT 1 FROM yupdates LIMIT 1').toArray().length;
    if (any === 0) this.switchForm();
  }

  /** Whether the note has had its first edit under the keep rule, so it is stored in the new form. */
  get switched(): boolean {
    return this.#switched;
  }

  #chunks(table: 'ystate' | 'kstate'): Uint8Array | null {
    const chunks = this.sql.exec<{ data: ArrayBuffer }>(`SELECT data FROM ${table} ORDER BY idx`).toArray();
    return chunks.length > 0 ? concat(chunks.map((row) => new Uint8Array(row.data))) : null;
  }

  #maxOldSeq(): number {
    return Number(this.sql.exec<{ seq: number | null }>('SELECT max(seq) AS seq FROM yupdates').toArray()[0]?.seq ?? 0);
  }

  /** The old-form copy is as this build last wrote it: no other build has written it since. */
  #copyIntact(): boolean {
    const last = this.sql.exec<{ old_seq: number }>('SELECT old_seq FROM kupdates ORDER BY seq DESC LIMIT 1').toArray()[0];
    const expected = last ? Number(last.old_seq) : Number(this.meta(OLD_SEQ) ?? 0);
    if (this.#maxOldSeq() !== expected) return false;
    const state = this.#chunks('ystate');
    return (state ? hashOf(state) : '') === (this.meta(OLD_HASH) ?? '');
  }

  /** Applies the state chunks in idx order, then every update row in seq order, under PERSISTENCE. */
  load(doc: Y.Doc): void {
    if (this.#switched && !this.#copyIntact()) {
      // Never content: the note reads the copy the earlier build left and switches again at its next edit.
      console.error('DocDO: the old-form copy was written by another build since the last save; reading it, and setting the new form aside');
      this.#unswitch();
    }
    const [stateTable, logTable] = this.#switched ? (['kstate', 'kupdates'] as const) : (['ystate', 'yupdates'] as const);
    const state = this.#chunks(stateTable);
    if (state) Y.applyUpdate(doc, state, PERSISTENCE);
    const updates = this.sql.exec<{ data: ArrayBuffer }>(`SELECT data FROM ${logTable} ORDER BY seq`).toArray();
    for (const row of updates) {
      const update = new Uint8Array(row.data);
      Y.applyUpdate(doc, update, PERSISTENCE);
      this.bytes += update.byteLength;
    }
    this.rows = updates.length;
    this.stateBytes = Y.encodeStateAsUpdate(doc).byteLength;
    if (this.meta('stateBytes') !== String(this.stateBytes)) this.setMeta('stateBytes', String(this.stateBytes));
    for (const row of this.sql.exec<{ kind: string; id: string; at: number }>('SELECT kind, id, at FROM revocations').toArray()) {
      if (row.kind in this.revoked) this.revoked[row.kind as RevocationKind].set(row.id, Number(row.at));
    }
    this.lastSeq = Number(this.sql.exec<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'kupdates'").toArray()[0]?.seq ?? 0);
    this.#oldSeq = this.#maxOldSeq();
    this.#oldStale = this.#switched && this.meta(OLD_STALE) === '1';
    // A copy left behind by a crash between a revived block and its rebuild is rebuilt before anyone reads it.
    if (this.#oldStale) this.rebuildOld(doc);
  }

  /**
   * The note's first edit under the keep rule: from here it is stored in the new form. Until now the two forms are
   * the same bytes, so the new form starts as a copy of the rows; the copy's fingerprint is taken from them.
   */
  switchForm(): void {
    if (this.#switched) return;
    this.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM kstate');
      this.sql.exec('DELETE FROM kupdates');
      this.sql.exec('INSERT INTO kstate (idx, data) SELECT idx, data FROM ystate');
      this.sql.exec('INSERT INTO kupdates (data, old_seq) SELECT data, seq FROM yupdates ORDER BY seq');
      const state = this.#chunks('ystate');
      this.setMeta(OLD_HASH, state ? hashOf(state) : '');
      this.setMeta(OLD_SEQ, String(this.#maxOldSeq()));
      this.setMeta(KEEP_FORM, '2');
    });
    this.#switched = true;
    this.#oldSeq = this.#maxOldSeq();
    this.lastSeq = Number(this.sql.exec<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'kupdates'").toArray()[0]?.seq ?? 0);
  }

  #unswitch(): void {
    this.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM kstate');
      this.sql.exec('DELETE FROM kupdates');
      this.sql.exec('DELETE FROM meta WHERE key IN (?, ?, ?, ?)', KEEP_FORM, OLD_HASH, OLD_SEQ, OLD_STALE);
    });
    this.#switched = false;
  }

  /** Persists a revocation before anyone acts on it; a principal keeps its latest time (A§8). */
  revoke(kind: RevocationKind, id: string, at: number): void {
    this.sql.exec(
      'INSERT INTO revocations (kind, id, at) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET at = max(at, excluded.at)',
      kind,
      id,
      at,
    );
    this.revoked[kind].set(id, Math.max(at, this.revoked[kind].get(id) ?? at));
  }

  /**
   * Persists an update `doc` has applied as a log row. It never compacts here: the update handler runs inside the
   * transaction, before the DocDO purges what a client frame left parked, and a compaction encodes parked structs
   * (comments.md §3, I2). An update too large for one row is left to `compactIfDue`, which the DocDO runs next.
   *
   * In the new form `old` is the same update as the earlier build writes it, or null when it changes nothing there;
   * `revived` says it brought a dead block back, which an update in the old form cannot say, so the copy is marked
   * behind in the same write and rebuilt (rebuildOld) once nothing is parked.
   */
  record(update: Uint8Array, old: Uint8Array | null = update, revived = false): void {
    if (!this.#switched) {
      if (update.byteLength > STATE_CHUNK_BYTES) {
        this.#oversized = true;
        return;
      }
      this.sql.exec('INSERT INTO yupdates (data) VALUES (?)', blob(update));
    } else {
      const behind = this.#oldStale || revived || (old !== null && old.byteLength > STATE_CHUNK_BYTES);
      if (update.byteLength > STATE_CHUNK_BYTES) {
        // The compaction that follows writes both forms afresh.
        this.#oversized = true;
        return;
      }
      this.storage.transactionSync(() => {
        if (behind && !this.#oldStale) this.setMeta(OLD_STALE, '1');
        else if (!behind && old !== null) {
          this.#oldSeq = Number(this.sql.exec<{ seq: number }>('INSERT INTO yupdates (data) VALUES (?) RETURNING seq', blob(old)).one().seq);
        }
        this.lastSeq = Number(this.sql.exec<{ seq: number }>('INSERT INTO kupdates (data, old_seq) VALUES (?, ?) RETURNING seq', blob(update), this.#oldSeq).one().seq);
      });
      if (behind) this.#oldStale = true;
    }
    this.rows += 1;
    this.bytes += update.byteLength;
    this.stateBytes += update.byteLength;
  }

  /** Whether the old-form copy is behind the new form and waits for rebuildOld. */
  get oldBehind(): boolean {
    return this.#oldStale;
  }

  /** Writes the old-form copy afresh from the new form. Call it only with nothing parked. */
  rebuildOld(doc: Y.Doc): void {
    if (!this.#switched) return;
    const old = encodeOldFormState(doc);
    this.storage.transactionSync(() => {
      this.#writeChunks('ystate', old);
      this.sql.exec('DELETE FROM yupdates');
      this.setMeta(OLD_HASH, hashOf(old));
      this.setMeta(OLD_SEQ, String(this.#maxOldSeq()));
      this.sql.exec('DELETE FROM meta WHERE key = ?', OLD_STALE);
      // The new form's rows name the copy's log as it is now: none.
      this.sql.exec('UPDATE kupdates SET old_seq = 0');
    });
    this.#oldSeq = 0;
    this.#oldStale = false;
  }

  /** The old-form copy's state as stored: its chunks and log rows merged. Null before the first edit. */
  oldCopy(): Uint8Array | null {
    return this.#switched ? this.storedOld() : null;
  }

  /** The rows the earlier build reads, merged: before the first edit the note itself, after it the copy. */
  storedOld(): Uint8Array | null {
    const parts: Uint8Array[] = [];
    const state = this.#chunks('ystate');
    if (state) parts.push(state);
    for (const row of this.sql.exec<{ data: ArrayBuffer }>('SELECT data FROM yupdates ORDER BY seq').toArray()) parts.push(new Uint8Array(row.data));
    return parts.length ? Y.mergeUpdates(parts) : new Uint8Array([0, 0]);
  }

  #writeChunks(table: 'ystate' | 'kstate', state: Uint8Array): void {
    this.sql.exec(`DELETE FROM ${table}`);
    for (let offset = 0, idx = 0; offset < state.byteLength; offset += STATE_CHUNK_BYTES, idx += 1) {
      this.sql.exec(`INSERT INTO ${table} (idx, data) VALUES (?, ?)`, idx, blob(state.subarray(offset, offset + STATE_CHUNK_BYTES)));
    }
  }

  /** Compacts when the log is due or an update was too large for a row. Call it only with nothing parked. */
  compactIfDue(doc: Y.Doc): void {
    if (this.#oversized || this.shouldCompact) this.compact(doc);
    else if (this.#oldStale) this.rebuildOld(doc);
  }

  get pendingRows(): number {
    return this.rows;
  }

  get shouldCompact(): boolean {
    return this.rows > COMPACT_MAX_ROWS || this.bytes > COMPACT_MAX_BYTES;
  }

  /** Swaps the log for the re-encoded live doc in one transaction; in the new form, both forms. */
  compact(doc: Y.Doc): void {
    const state = Y.encodeStateAsUpdate(doc);
    const old = this.#switched ? encodeOldFormState(doc) : null;
    this.storage.transactionSync(() => {
      if (old) {
        this.#writeChunks('kstate', state);
        this.sql.exec('DELETE FROM kupdates');
        this.#writeChunks('ystate', old);
        this.sql.exec('DELETE FROM yupdates');
        this.setMeta(OLD_HASH, hashOf(old));
        this.setMeta(OLD_SEQ, '0');
        this.sql.exec('DELETE FROM meta WHERE key = ?', OLD_STALE);
      } else {
        this.#writeChunks('ystate', state);
        this.sql.exec('DELETE FROM yupdates');
      }
      this.setMeta('stateBytes', String(state.byteLength));
    });
    this.rows = 0;
    this.bytes = 0;
    this.#oversized = false;
    this.#oldSeq = 0;
    this.#oldStale = false;
    this.stateBytes = state.byteLength;
    this.compacted?.();
    this.onCompacted?.();
  }

  /** Called after each compaction (the DocDO re-counts the note's text there, A§5.1). */
  compacted: (() => void) | null = null;

  meta(key: string): string | null {
    return this.sql.exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', key).toArray()[0]?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.sql.exec('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }
}

/**
 * One ack per socket per window, sent when the window closes, naming the deletes the acked frames carried, the note's
 * and each payload's. A payload's coverage is the clock ranges of the acked frames themselves, as far as the server
 * holds them, so an ack tells a client nothing it did not send. Keyed by the socket itself: a client may
 * reuse its connection id while the DO still holds the old socket, whose close must never cancel the new one's ack.
 * In memory: a wake simply sends none.
 */
export class AckCoalescer<Socket extends object> {
  private readonly pending = new Map<Socket, { timer: ReturnType<typeof setTimeout>; deletes: DeleteSet[]; payloads: Map<string, { sv: Map<number, number>; deletes: DeleteSet[] }> }>();

  constructor(
    private readonly send: (socket: Socket, deletes: DeleteSet, payloads: Map<string, { sv: Map<number, number>; deletes: DeleteSet }>) => void,
    private readonly windowMs: number,
  ) {}

  /** `payload` names the payload doc the acked frame wrote, and `covered` the clocks the frame put there; the note's otherwise. */
  schedule(socket: Socket, deletes?: DeleteSet, payload?: string, covered?: Map<number, number>): void {
    let entry = this.pending.get(socket);
    if (!entry) {
      const timer = setTimeout(() => {
        const due = this.pending.get(socket);
        this.pending.delete(socket);
        const payloads = new Map([...(due?.payloads ?? [])].map(([id, { sv, deletes: sets }]) => [id, { sv, deletes: Y.mergeDeleteSets(sets) }] as const));
        this.send(socket, Y.mergeDeleteSets(due?.deletes ?? []), payloads);
      }, this.windowMs);
      entry = { timer, deletes: [], payloads: new Map() };
      this.pending.set(socket, entry);
    }
    if (payload === undefined) {
      if (deletes) entry.deletes.push(deletes);
      return;
    }
    let acked = entry.payloads.get(payload);
    if (!acked) entry.payloads.set(payload, (acked = { sv: new Map(), deletes: [] }));
    if (deletes) acked.deletes.push(deletes);
    for (const [client, clock] of covered ?? []) {
      if ((acked.sv.get(client) ?? 0) < clock) acked.sv.set(client, clock);
    }
  }

  cancel(socket: Socket): void {
    const entry = this.pending.get(socket);
    if (entry) clearTimeout(entry.timer);
    this.pending.delete(socket);
  }

  /** Sends the socket's pending ack now, before its window closes: the socket is about to be closed (T9.58d). */
  flush(socket: Socket): void {
    const due = this.pending.get(socket);
    if (!due) return;
    clearTimeout(due.timer);
    this.pending.delete(socket);
    const payloads = new Map([...due.payloads].map(([id, { sv, deletes: sets }]) => [id, { sv, deletes: Y.mergeDeleteSets(sets) }] as const));
    this.send(socket, Y.mergeDeleteSets(due.deletes), payloads);
  }
}
