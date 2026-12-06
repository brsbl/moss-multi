// Ack coverage (A§5.1 Acks, A§10.6): this client's writes are on the server once an ack's state vector covers their
// structs and the deletes acked since they were made cover their deletes. A delete never moves a state vector, so a
// state vector alone would settle a delete the server has not seen. The note and each payload doc (A§10.10) are
// covered separately: an ack names each payload it covers in `p`, with only the clocks its window's frames carried, so
// coverage is the vectors and deletes of every ack since the writes were made, merged.
import { base64ToBytes, type PayloadAck, type ServerEvent } from '@moss-multi/protocol/sync';
import * as Y from 'yjs';

type DeleteSet = ReturnType<typeof Y.createDeleteSet>;
export type Ack = Extract<ServerEvent, { t: 'ack' }>;

/** The note's own writes. */
const NOTE = '';

interface Write {
  update: Uint8Array;
  /** The clocks it reaches. */
  ends: Map<number, number>;
  /** A payload write the DocDO's last usage figure may already include (made before it, still unacked). */
  counted?: boolean;
}

interface Pending {
  writes: Write[];
  /** Every delete acked since the writes were made, merged as each ack arrives. */
  acked: DeleteSet | null;
  sv: Map<number, number>;
}

/** Payload `id`'s entry in an ack: an own key holding an object, so an id like `constructor` reads nothing inherited. */
function payloadCoverage(ack: Ack, id: string): PayloadAck | undefined {
  const entry: unknown = ack.p && Object.hasOwn(ack.p, id) ? ack.p[id] : undefined;
  return entry !== null && typeof entry === 'object' && typeof (entry as PayloadAck).sv === 'string' ? (entry as PayloadAck) : undefined;
}

export class AckLedger {
  readonly #pending = new Map<string, Pending>();
  /** Payloads whose writes are set aside (PayloadSync parks them): kept and settled by acks, but not unacked. */
  readonly #parked = new Set<string>();

  /** Some local write is not yet covered by an ack. */
  get unacked(): boolean {
    for (const id of this.#pending.keys()) if (!this.#parked.has(id)) return true;
    return false;
  }

  /** A local write, as the doc emitted it: the note's, or payload `id`'s. */
  wrote(update: Uint8Array, id: string = NOTE): void {
    let pending = this.#pending.get(id);
    if (!pending) this.#pending.set(id, (pending = { writes: [], acked: null, sv: new Map() }));
    pending.writes.push({ update, ends: Y.parseUpdateMeta(update).to });
  }

  /** The unacknowledged writes of the note or payload `id`, one update per local transaction, in order: what a replay sends (replay.ts). */
  pending(id: string = NOTE): readonly Uint8Array[] {
    return this.#pending.get(id)?.writes.map((write) => write.update) ?? [];
  }

  /**
   * The note's unacked writes become one write: what the window took back in place after a refusal goes out with the
   * writes it takes back, as deleted items that add nothing, never as their inserts alone (T9.63).
   */
  fold(id: string = NOTE): void {
    const pending = this.#pending.get(id);
    if (!pending || pending.writes.length < 2) return;
    const update = Y.mergeUpdates(pending.writes.map((write) => write.update));
    pending.writes = [{ update, ends: Y.parseUpdateMeta(update).to }];
  }

  /** Sets payload `id`'s writes aside (true), or counts them as unacked again (false). */
  park(id: string, parked: boolean): void {
    if (parked) this.#parked.add(id);
    else this.#parked.delete(id);
  }

  /** Replay only unacknowledged writes if a channel recovers without reconnecting. */
  pendingUpdate(id: string = NOTE): Uint8Array | null {
    const writes = this.#pending.get(id)?.writes;
    return writes?.length ? Y.mergeUpdates(writes.map((write) => write.update)) : null;
  }

  /**
   * The bytes of the payload writes no ack has covered yet, made since the DocDO's last usage figure: growth that
   * figure does not include. One made before it may have persisted with its ack lost, and is in it (B207).
   */
  pendingPayloadBytes(): number {
    let bytes = 0;
    for (const [id, pending] of this.#pending) {
      if (id !== NOTE) for (const write of pending.writes) if (!write.counted) bytes += write.update.byteLength;
    }
    return bytes;
  }

  /** The DocDO reported its usage: every payload write pending now is counted in it. */
  usageReported(): void {
    for (const [id, pending] of this.#pending) if (id !== NOTE) for (const write of pending.writes) write.counted = true;
  }

  /** The payloads with unacked writes. */
  pendingPayloads(): string[] {
    return [...this.#pending.keys()].filter((id) => id !== NOTE);
  }

  /** Reads an ack; true when it settles every pending write. */
  acked(ack: Ack): boolean {
    for (const [id, pending] of [...this.#pending]) {
      const coverage = id === NOTE ? ack : payloadCoverage(ack, id);
      if (!coverage) continue;
      if (coverage.ds) {
        const ds = Y.decodeSnapshot(base64ToBytes(coverage.ds)).ds;
        pending.acked = pending.acked ? Y.mergeDeleteSets([pending.acked, ds]) : ds;
      }
      for (const [client, clock] of Y.decodeStateVector(base64ToBytes(coverage.sv))) {
        if ((pending.sv.get(client) ?? 0) < clock) pending.sv.set(client, clock);
      }
      // Each write the acks cover settles on its own, so a large paste's batches leave the ledger as they are acked and
      // a resync resends only what is still in flight. Structs past the acked vector settle nothing yet.
      const reached = pending.writes.filter((write) => [...write.ends].every(([client, clock]) => (pending.sv.get(client) ?? 0) >= clock));
      if (reached.length === 0) continue;
      const covered = Y.createSnapshot(pending.acked ?? Y.createDeleteSet(), pending.sv);
      const settled = new Set(reached.filter((write) => Y.snapshotContainsUpdate(covered, write.update)));
      if (settled.size > 0) pending.writes = pending.writes.filter((write) => !settled.has(write));
      if (pending.writes.length === 0) {
        this.#pending.delete(id);
        this.#parked.delete(id);
      }
    }
    return !this.unacked;
  }
}
