// A doc session's unsent edits, kept on the device (A§10.6). The session's one seam: every local write the ack ledger
// takes is kept here as it is made (`wrote›), and let go only once the ledger no longer holds it, that is once a DocDO
// ack covers it (`settle›): never on a timer, never because it was sent. A session owns what it keeps by a Web Lock
// held for its life; a tab that closes, reloads or is killed releases it, and the next session of the note (this tab's
// or another's) claims what is left, one claim at a time, and applies it into its synced doc (`restore›). The writes
// keep their Yjs ids, so the server can only ever take them once, and they merge as any edit does. What cannot be sent
// is offered back (`handBack›, handback.ts).
import * as Y from 'yjs';
import { CLIENT_PROTOCOL, MIN_CLIENT_PROTOCOL } from '@moss-multi/protocol/client-protocol';
import type { HandBackReason } from '@moss-multi/protocol/unsent';
import { namedPayloadIds, type PayloadDocs } from '@moss-multi/sync/payload-docs';
import { decodeBody, encodeBody, type EditBody, type EditKind } from './body.ts';
import { claimLock, deviceReady, isDiscarded, ownerLock, publishKept, type Device } from './device.ts';
import { offerBodies } from './handback.ts';
import type { StoredEdit } from './store.ts';
import { integrates, partsOf } from './words.ts';

/** The origin restored writes apply under: the session sends them as its own, and no undo step takes them. */
export const RESTORE_ORIGIN = Symbol('moss-multi:unsent-restore');

/** What `settle› reads: the ack ledger's unacked writes (acks.ts). */
export interface PendingWrites {
  pending(id?: string): readonly Uint8Array[];
  pendingPayloads(): string[];
}

interface Kept {
  body: EditBody;
  seq: number;
  at: number;
  /** Its row, once stored. */
  key: number | null;
  /** An ack covered it (or it was handed back): it is not stored, or its row goes. */
  settled: boolean;
  handedBack: HandBackReason | null;
}

interface Claimed {
  edit: StoredEdit;
  body: EditBody;
}

const titleOf = (doc: Y.Doc): string => {
  try {
    return doc.getText('title').toString();
  } catch {
    return '';
  }
};

/** This tab's live keepers, for a reload the person chose to discard their edits with (reload-guard.ts). */
const live = new Set<UnsentKeeper>();
let windowDiscarded = false;

/**
 * "Reload anyway": what this window keeps goes, as the dialog says, and nothing more is stored before the reload.
 * What other tabs, or closed ones, left on the device stays.
 */
export async function discardThisWindow(): Promise<void> {
  windowDiscarded = true;
  await Promise.all([...live].map((keeper) => {
    keeper.discard();
    return keeper.flushed();
  }));
}

export class UnsentKeeper {
  readonly owner = crypto.randomUUID();
  #device: Device | null = null;
  #ready = false;
  #release: (() => void) | null = null;
  /** Kept writes not settled yet, by the bytes the ledger holds. */
  readonly #kept = new Map<Uint8Array, Kept>();
  /** Not stored yet. */
  #queue: Kept[] = [];
  #scheduled = false;
  #seq = 0;
  #chain: Promise<void>;
  #broken = false;
  #suggesting = false;
  #disposed = false;
  /** The claimed edit whose write the doc is about to emit (`restore›). */
  #adopting: Kept | null = null;
  #restoreDone: () => void = () => {};
  /** Resolves once `restore› has run, or the session ended first. */
  readonly restored = new Promise<void>((resolve) => { this.#restoreDone = resolve; });

  constructor(readonly docId: string, readonly doc: Y.Doc, readonly payloads: PayloadDocs, device: Promise<Device | null> = deviceReady()) {
    live.add(this);
    this.#chain = device.then(async (found) => {
      if (!found || this.#disposed) return;
      this.#release = await found.locks.hold(ownerLock(this.owner));
      if (this.#disposed) {
        this.#release();
        return;
      }
      this.#device = found;
      this.#publish();
    }).catch(() => undefined).finally(() => {
      this.#ready = true;
      this.#publish();
    });
  }

  /** The note's unacked edits are kept on the device, where they outlive this tab. */
  get onDevice(): boolean {
    return this.#device !== null && !this.#broken && !this.#device.framed && !isDiscarded() && !this.#suggesting;
  }

  #publish(): void {
    if (!this.#ready) return;
    publishKept(this.docId, this, this.#disposed ? null : this.onDevice);
  }

  /** Resolves once everything asked of the store so far is done. */
  async flushed(): Promise<void> {
    let seen: Promise<void> | null = null;
    while (seen !== this.#chain) {
      seen = this.#chain;
      await seen;
    }
  }

  #then(step: () => Promise<void> | void): void {
    this.#chain = this.#chain.then(step).catch(() => this.#fail());
  }

  #fail(): void {
    if (this.#broken) return;
    this.#broken = true;
    this.#publish();
  }

  /** A local write the ledger took: the note's, or payload `payload›'s. */
  wrote(update: Uint8Array, payload?: string): void {
    const adopting = this.#adopting;
    if (adopting) {
      this.#adopting = null;
      adopting.body.update = update;
      this.#kept.set(update, adopting);
      return;
    }
    if (this.#disposed) return;
    const doc = payload === undefined ? this.doc : this.payloads.get(payload);
    const kind: EditKind = payload === undefined ? 'note' : 'payload';
    const body: EditBody = { kind, update, parts: doc ? partsOf(doc, update) : [], title: titleOf(this.doc) };
    if (payload !== undefined) body.payload = payload;
    this.#keep(update, body);
  }

  /**
   * This session suggests. A suggestion's ops are not kept: their leases belong to this window's fork, which resends
   * what it still owes after a reconnect, and no reply tells this session when one has landed. So while it suggests,
   * its notice says what is true: the edits are kept in this window.
   */
  suggesting(): void {
    if (this.#suggesting) return;
    this.#suggesting = true;
    this.#publish();
  }

  /** What this session keeps goes, unsent and not offered back: a cut paste is rolled back instead (T3.B32). */
  discard(): void {
    const all = [...new Set(this.#kept.values())];
    if (all.length) this.#settle(all);
  }

  #keep(id: Uint8Array, body: EditBody): void {
    const kept: Kept = { body, seq: this.#seq++, at: Date.now(), key: null, settled: false, handedBack: null };
    this.#kept.set(id, kept);
    this.#queue.push(kept);
    this.#schedule();
  }

  #schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    this.#then(() => this.#flush());
  }

  async #flush(): Promise<void> {
    this.#scheduled = false;
    const batch = this.#queue.splice(0).filter((kept) => !kept.settled || kept.handedBack);
    const device = this.#device;
    if (!device || this.#broken || isDiscarded() || windowDiscarded || batch.length === 0) return;
    const edits = await Promise.all(batch.map(async (kept) => ({
      account: device.account,
      doc: this.docId,
      owner: this.owner,
      seq: kept.seq,
      state: kept.handedBack ? 'handed-back' as const : 'pending' as const,
      ...(kept.handedBack ? { reason: kept.handedBack } : {}),
      protocol: CLIENT_PROTOCOL,
      at: kept.at,
      sealed: await device.seal(encodeBody(kept.body)),
    })));
    const keys = await device.store.add(edits);
    batch.forEach((kept, index) => { kept.key = keys[index]; });
    // Acked while it was being stored.
    const late = keys.filter((_, index) => batch[index].settled && !batch[index].handedBack);
    if (late.length) await device.store.remove(late);
  }

  #settle(list: Kept[]): void {
    const stored: number[] = [];
    for (const kept of list) {
      kept.settled = true;
      for (const [id, entry] of this.#kept) if (entry === kept) this.#kept.delete(id);
      if (kept.key !== null) stored.push(kept.key);
    }
    if (stored.length) this.#then(async () => { await this.#device?.store.remove(stored); });
  }

  /** After an ack: every kept write the ledger no longer holds is on the server, and goes. */
  settle(ledger: PendingWrites): void {
    if (this.#kept.size === 0) return;
    const live = new Set<Uint8Array>(ledger.pending());
    for (const id of ledger.pendingPayloads()) for (const update of ledger.pending(id)) live.add(update);
    const acked: Kept[] = [];
    for (const [id, kept] of this.#kept) if (!live.has(id)) acked.push(kept);
    if (acked.length) this.#settle(acked);
  }

  /** This note's pending edits no live session owns, now this session's, opened; those that cannot be opened stay. */
  async #claim(device: Device): Promise<Claimed[]> {
    const edits = await device.locks.exclusive(claimLock(device.account, this.docId), async () => {
      const held = await device.locks.held();
      return device.store.claim(device.account, this.docId, (owner) => owner === this.owner || held.has(ownerLock(owner)), this.owner);
    });
    const claimed: Claimed[] = [];
    for (const edit of edits) {
      try {
        const body = decodeBody(await device.open(edit.sealed));
        if (body) claimed.push({ edit, body });
      } catch {
        // sealed under a key this account no longer has: it cannot be read, so it is neither sent nor offered
      }
    }
    return claimed;
  }

  async #offer(device: Device | null, reason: HandBackReason, items: { body: EditBody; key: number | null; at: number }[]): Promise<void> {
    // A suggestion is offered back as one, whatever ended its note: its words were never the note's.
    const suggested = reason === 'suggestion' ? [] : items.filter((item) => item.body.kind === 'suggest');
    if (suggested.length) {
      await this.#offer(device, 'suggestion', suggested);
      items = items.filter((item) => item.body.kind !== 'suggest');
    }
    if (items.length === 0) return;
    const keys = items.flatMap((item) => (item.key === null ? [] : [item.key]));
    if (device && keys.length) await device.store.mark(keys, { state: 'handed-back', reason });
    offerBodies(this.docId, reason, items.map((item) => item.body), keys, Math.min(...items.map((item) => item.at)));
  }

  /**
   * Once, after the session's first sync: what earlier sessions of the note left on this device goes out, in the order
   * it was written, through this session's doc, as its own writes. `canWrite›: the role lets this person edit.
   * `arrival›: resolves once the payload docs named are in (doc-session.ts).
   */
  async restore({ canWrite, arrival }: { canWrite: boolean; arrival: (ids: Set<string>) => Promise<void> }): Promise<void> {
    try {
      await this.#restore(canWrite, arrival);
    } catch {
      this.#fail();
    } finally {
      this.#restoreDone();
    }
  }

  async #restore(canWrite: boolean, arrival: (ids: Set<string>) => Promise<void>): Promise<void> {
    await this.flushed();
    const device = this.#device;
    if (!device || this.#disposed || isDiscarded()) return;
    const claimed = await this.#claim(device);
    if (claimed.length === 0 || this.#disposed) return;
    const back = new Map<HandBackReason, Claimed[]>();
    const handBack = (reason: HandBackReason, item: Claimed) => back.set(reason, [...(back.get(reason) ?? []), item]);
    const writes: Claimed[] = [];
    for (const item of claimed) {
      if (item.edit.protocol < MIN_CLIENT_PROTOCOL) handBack('outdated', item);
      else if (item.body.kind === 'suggest') handBack('suggestion', item);
      else if (!canWrite) handBack('revoked', item);
      else writes.push(item);
    }
    const named = namedPayloadIds(this.doc);
    const gone: number[] = [];
    const apply = (doc: Y.Doc, item: Claimed) => {
      const update = item.body.update;
      if (!update || !integrates(doc, update)) {
        handBack('unresolved', item);
        return;
      }
      const kept: Kept = { body: item.body, seq: this.#seq++, at: item.edit.at, key: item.edit.key, settled: false, handedBack: null };
      this.#adopting = kept;
      try {
        Y.applyUpdate(doc, update, RESTORE_ORIGIN);
      } finally {
        // Nothing emitted: the doc, and so the server, already holds all of it.
        if (this.#adopting === kept) gone.push(item.edit.key);
        this.#adopting = null;
      }
    };
    // The note first: it holds the elements that name payloads made with it, as on a reconnect (doc-session.ts).
    for (const item of writes) if (item.body.kind === 'note' && !this.#disposed) apply(this.doc, item);
    const byPayload = new Map<string, Claimed[]>();
    for (const item of writes) {
      if (item.body.kind !== 'payload' || item.body.payload === undefined) continue;
      byPayload.set(item.body.payload, [...(byPayload.get(item.body.payload) ?? []), item]);
    }
    for (const [id, items] of byPayload) {
      if (this.#disposed) break;
      // A payload the server's note never named was made with these writes: nothing of it is on the server to wait for.
      const fresh = !named.has(id);
      const payload = this.payloads.hold(id, fresh);
      if (!fresh) await arrival(new Set([id]));
      for (const item of items) if (!this.#disposed) apply(payload, item);
    }
    if (gone.length) await device.store.remove(gone);
    for (const [reason, items] of back) await this.#offer(device, reason, items.map((item) => ({ body: item.body, key: item.edit.key, at: item.edit.at })));
  }

  /**
   * The note's edits can no longer land for `reason`: this session's unacked words, and any earlier session's left
   * on this device for the note, are offered back and kept, as offered back, until dismissed.
   */
  async handBack(reason: HandBackReason): Promise<void> {
    const mine = [...new Set(this.#kept.values())];
    this.#kept.clear();
    for (const kept of mine) kept.handedBack = reason;
    this.#restoreDone();
    let done: () => void = () => {};
    const finished = new Promise<void>((resolve) => { done = resolve; });
    this.#then(async () => {
      try {
        await this.#flush();
        const device = this.#device;
        const items: { body: EditBody; key: number | null; at: number }[] = mine.map((kept) => ({ body: kept.body, key: kept.key, at: kept.at }));
        if (device && !isDiscarded()) {
          // Stored as pending before the refusal: offered back now.
          for (const item of await this.#claim(device)) items.push({ body: item.body, key: item.edit.key, at: item.edit.at });
        }
        await this.#offer(device, reason, items);
      } finally {
        done();
      }
    });
    await finished;
  }

  /** The session is torn down: what it still keeps is stored, then left for the next session of the note. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    live.delete(this);
    this.#adopting = null;
    this.#restoreDone();
    publishKept(this.docId, this, null);
    const release = () => {
      this.#release?.();
      this.#release = null;
    };
    if (this.#queue.length === 0 && this.#release) {
      release();
      return;
    }
    this.#chain = this.#chain.then(() => this.#flush()).catch(() => undefined).finally(release);
  }
}

/**
 * What earlier sessions left for `docId› that no session can send (the note is gone, or she can no longer edit it),
 * offered back without opening the note (flush.ts).
 */
export async function handBackLeftovers(device: Device, docId: string, reason: HandBackReason): Promise<void> {
  const keeper = new UnsentKeeper(docId, new Y.Doc(), { get: () => undefined } as unknown as PayloadDocs, Promise.resolve(device));
  try {
    await keeper.flushed();
    await keeper.handBack(reason);
  } finally {
    keeper.dispose();
  }
}
