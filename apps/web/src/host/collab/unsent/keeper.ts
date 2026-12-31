// A doc session's unsent edits, kept on the device (A§10.6). The session's one seam: every local write the ack ledger
// takes is kept here as it is made (`wrote›), and let go only once the ledger no longer holds it, that is once a DocDO
// ack covers it (`settle›): never on a timer, never because it was sent. A session owns what it keeps by a Web Lock
// held for its life; a tab that closes, reloads or is killed releases it, and the next session of the note (this tab's
// or another's) claims what is left, one claim at a time, and applies it into its synced doc (`restore›). The writes
// keep their Yjs ids, so the server can only ever take them once, and they merge as any edit does. What cannot be sent
// is offered back (`handBack›, handback.ts). A restore runs again on every sync, and whenever another tab says the
// note's records changed or a session that owns some lets go, so a closed tab's words never wait for the next open.
import * as Y from 'yjs';
import { CLIENT_PROTOCOL, MIN_CLIENT_PROTOCOL } from '@moss-multi/protocol/client-protocol';
import type { HandBackReason } from '@moss-multi/protocol/unsent';
import { namedPayloadIds, type PayloadDocs } from '@moss-multi/sync/payload-docs';
import type { PasteRecord, PasteSpan } from '@moss-multi/sync/paste-rollback';
import { decodeBody, encodeBody, type EditBody, type EditKind } from './body.ts';
import { adoptJournal, announceRows, claimLock, deviceReady, isDiscarded, onDiscard, onRows, ownerLock, publishKept, publishWaiting, type Device } from './device.ts';
import { offerBodies } from './handback.ts';
import type { StoredEdit } from './store.ts';
import { integrates, partsOf } from './words.ts';

/** The origin restored writes apply under: the session sends them as its own, and no undo step takes them. */
export const RESTORE_ORIGIN = Symbol('moss-multi:unsent-restore');

/** What a restore needs of its session, read each time it runs. */
export interface RestoreOptions {
  /** The role lets this person edit. */
  canWrite: boolean;
  /** Resolves once the payload docs named are in, or the wait gave up: true when they are. */
  arrival: (ids: Set<string>) => Promise<boolean | void>;
  /**
   * The server confirms she can no longer edit the note (not only this session's view-only open, a share link's or a
   * stale role's): what she left is offered back. Without it, it waits on the device for a session that can send it.
   */
  revoked?: () => Promise<boolean>;
}

/** How long a scan waits after a change another session announced, so a burst of typing is one look. */
const SCAN_DELAY_MS = 150;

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
  /** Its journal copy, until its row is stored or it settles (journal.ts). */
  journal: string | null;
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
 * "Reload anyway": what this window cannot keep through the reload goes, as the dialog says, and nothing more is
 * stored before it. What is on the device (this window's, other tabs', closed ones') stays.
 */
export async function discardThisWindow(): Promise<void> {
  // Words a session keeps safely on the device stay: the reload sends them, or offers them back to copy. Only what
  // cannot outlive the window (a suggesting session's, one whose store failed) goes.
  const keeping = [...live].filter((keeper) => keeper.onDevice);
  await Promise.all(keeping.map((keeper) => keeper.flushed()));
  windowDiscarded = true;
  await Promise.all([...live].filter((keeper) => !keeping.includes(keeper)).map((keeper) => {
    keeper.discard();
    return keeper.flushed();
  }));
}

/** Resolves once every session of this tab has stored what it keeps (a reload that keeps them, reload-guard.ts). */
export async function allKeptFlushed(): Promise<void> {
  await Promise.all([...live].map((keeper) => keeper.flushed()));
}

// A sign-out's discard, in this tab or another: nothing more is stored, and what is being stored finishes first.
onDiscard(async () => {
  for (const keeper of live) keeper.republish();
  await allKeptFlushed();
});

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
  /** Claimed but not applied: she could not write this session, or its payload had not arrived. Tried again later. */
  #held: Claimed[] = [];
  /** Asks the session to run a restore again (`onMore›). */
  #more: (() => void) | null = null;
  #restoring: Promise<void> | null = null;
  #next: RestoreOptions | null = null;
  #scanTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #watching = new Set<string>();
  /** The last scan found records of the note this session does not hold. */
  #waits = false;
  #unlisten: () => void = () => {};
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
      // The browser took the store away (a cleared site, eviction): nothing more is kept, and the notice says so.
      const unlost = found.store.onLost(() => this.#fail());
      const unrows = onRows((doc, from) => {
        if (doc === this.docId && from !== this) this.#scanSoon();
      });
      this.#unlisten = () => {
        unlost();
        unrows();
      };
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

  /** Says again where its edits are kept: after a discard chosen in any tab. */
  republish(): void {
    this.#publish();
  }

  /** True when a reload loses nothing of this session's: it keeps no edit, or keeps them all on the device. */
  get reloadKeeps(): boolean {
    if (this.#disposed) return true;
    if (this.#suggesting) return false;
    return this.onDevice || (this.#kept.size === 0 && this.#queue.length === 0);
  }

  /** `more› runs a restore again when a closed tab's records could now be picked up (doc-session.ts). */
  onMore(more: () => void): void {
    this.#more = more;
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

  /**
   * What this session keeps goes, unsent and not offered back: a cut paste is rolled back instead (T3.B32). Given the
   * pastes' records, only their own writes go; the rest stays kept, to be offered back.
   */
  discard(pastes?: readonly PasteRecord[]): void {
    const all = [...new Set(this.#kept.values())];
    const gone = pastes ? all.filter((kept) => pasted(kept.body, pastes)) : all;
    if (gone.length) this.#settle(gone);
  }

  #keep(id: Uint8Array, body: EditBody): void {
    const kept: Kept = { body, seq: this.#seq++, at: Date.now(), key: null, settled: false, handedBack: null, journal: null };
    // A copy now, before anything asynchronous: the page may be gone before the store has the row.
    const device = this.#device;
    if (device?.journal && !isDiscarded() && !windowDiscarded) {
      kept.journal = device.journal.write({ account: device.account, doc: this.docId, owner: this.owner, seq: kept.seq, at: kept.at, protocol: CLIENT_PROTOCOL }, encodeBody(body));
    }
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
    // Discarded: nothing of it is kept, the copies included. Broken: the copies stay for the next session.
    if (device && (isDiscarded() || windowDiscarded)) this.#unjournal(batch);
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
    this.#unjournal(batch);
    // Acked while it was being stored.
    const late = keys.filter((_, index) => batch[index].settled && !batch[index].handedBack);
    if (late.length) await device.store.remove(late);
    announceRows(this.docId, this);
  }

  #unjournal(list: Kept[]): void {
    for (const kept of list) {
      if (kept.journal === null) continue;
      this.#device?.journal?.remove(kept.journal);
      kept.journal = null;
    }
  }

  #settle(list: Kept[]): void {
    this.#unjournal(list);
    const stored: number[] = [];
    for (const kept of list) {
      kept.settled = true;
      for (const [id, entry] of this.#kept) if (entry === kept) this.#kept.delete(id);
      if (kept.key !== null) stored.push(kept.key);
    }
    if (stored.length) {
      this.#then(async () => {
        await this.#device?.store.remove(stored);
        announceRows(this.docId, this);
        // A scan that read these rows before they were acked would leave "not synced yet" up: look again.
        if (this.#waits) this.#scanSoon();
      });
    }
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
    // What a page that went mid-store left in the journal is stored first, so it is claimed with the rest.
    await adoptJournal(device).catch(() => undefined);
    const edits = await device.locks.exclusive(claimLock(device.account, this.docId), async () => {
      const held = await device.locks.held();
      return device.store.claim(device.account, this.docId, (owner) => owner === this.owner || held.has(ownerLock(owner)), this.owner);
    });
    const claimed: Claimed[] = [];
    const unreadable: number[] = [];
    for (const edit of edits) {
      try {
        const body = decodeBody(await device.open(edit.sealed));
        if (body) claimed.push({ edit, body });
        else unreadable.push(edit.key);
      } catch {
        // Sealed under a key this account no longer has: it can never be read, sent or offered back, so it goes.
        unreadable.push(edit.key);
      }
    }
    if (unreadable.length) await device.store.remove(unreadable);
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
   * After each sync of the session (and when `onMore› asks): what earlier sessions of the note left on this device goes
   * out, in the order it was written, through this session's doc, as its own writes. Runs one at a time; one asked for
   * while another runs follows it.
   */
  restore(options: RestoreOptions): Promise<void> {
    this.#next = options;
    if (this.#restoring) return this.#restoring;
    this.#restoring = (async () => {
      while (this.#next && !this.#disposed) {
        const next = this.#next;
        this.#next = null;
        try {
          await this.#restore(next);
        } catch {
          this.#fail();
        }
      }
    })().finally(() => {
      this.#restoring = null;
      this.#restoreDone();
      void this.#scan();
    });
    return this.#restoring;
  }

  #scanSoon(): void {
    clearTimeout(this.#scanTimer);
    this.#scanTimer = setTimeout(() => void this.#scan(), SCAN_DELAY_MS);
  }

  /**
   * Whether records of this note wait on the device that this session does not hold, and why: a live session in
   * another tab owns them (its lock is watched, and a restore runs once it frees), nobody does (a restore runs now),
   * or this session claimed them and could not apply them yet.
   */
  async #scan(): Promise<void> {
    const device = this.#device;
    if (!device || this.#disposed || this.#broken || isDiscarded()) {
      publishWaiting(this.docId, this, false);
      return;
    }
    let rows: StoredEdit[];
    let held: Set<string>;
    try {
      [rows, held] = await Promise.all([device.store.list(device.account, this.docId), device.locks.held()]);
    } catch {
      return;
    }
    if (this.#disposed) return;
    const mine = new Set<number>();
    for (const kept of this.#kept.values()) if (kept.key !== null) mine.add(kept.key);
    const waiting = rows.filter((row) => row.state === 'pending' && !mine.has(row.key));
    this.#waits = waiting.length > 0;
    publishWaiting(this.docId, this, this.#waits);
    let free = false;
    for (const row of waiting) {
      if (row.owner === this.owner) continue;
      if (held.has(ownerLock(row.owner))) this.#watch(device, row.owner);
      else free = true;
    }
    if (free) this.#more?.();
  }

  #watch(device: Device, owner: string): void {
    if (this.#watching.has(owner)) return;
    this.#watching.add(owner);
    void device.locks.released(ownerLock(owner)).then(() => {
      this.#watching.delete(owner);
      if (!this.#disposed) this.#more?.();
    });
  }

  async #restore({ canWrite, arrival, revoked }: RestoreOptions): Promise<void> {
    await this.flushed();
    const device = this.#device;
    if (!device || this.#disposed || isDiscarded()) return;
    const claimed = [...this.#held.splice(0), ...await this.#claim(device)].sort((a, b) => a.edit.key - b.edit.key);
    if (claimed.length === 0 || this.#disposed) return;
    const back = new Map<HandBackReason, Claimed[]>();
    const handBack = (reason: HandBackReason, item: Claimed) => back.set(reason, [...(back.get(reason) ?? []), item]);
    const writes: Claimed[] = [];
    const unwritable: Claimed[] = [];
    for (const item of claimed) {
      // Kept by a bundle the server no longer admits: this bundle cannot know what that one meant, so it is offered
      // back to copy, never applied (A§10.6).
      if (item.edit.protocol < MIN_CLIENT_PROTOCOL) handBack('outdated', item);
      else if (item.body.kind === 'suggest') handBack('suggestion', item);
      else if (!canWrite) unwritable.push(item);
      else writes.push(item);
    }
    if (unwritable.length) {
      // Offered back only once the server confirms she can no longer edit; otherwise they wait for a session that can.
      if (await (revoked?.() ?? Promise.resolve(false)).catch(() => false)) for (const item of unwritable) handBack('revoked', item);
      else this.#held.push(...unwritable);
    }
    const named = namedPayloadIds(this.doc);
    const gone: number[] = [];
    // Loaded only when there is something to restore: it stays out of the editor's first load.
    const { lostOnArrival } = writes.length ? await import('@moss-multi/sync/keep-rule') : { lostOnArrival: () => false };
    const apply = (doc: Y.Doc, item: Claimed) => {
      const update = item.body.update;
      // Words for a block collected since (T9.57) would land where nothing shows them, and go out that way: offered back.
      if (!update || !integrates(doc, update) || lostOnArrival(doc, Y.decodeUpdate(update).structs)) {
        handBack('unresolved', item);
        return;
      }
      const kept: Kept = { body: item.body, seq: this.#seq++, at: item.edit.at, key: item.edit.key, settled: false, handedBack: null, journal: null };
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
      // A payload that does not arrive in time is tried again at the next restore; the others go on meanwhile.
      if (!fresh && (await arrival(new Set([id]))) === false) {
        this.#held.push(...items);
        continue;
      }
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
          // Stored as pending before the refusal, or claimed and not applied yet: offered back now.
          for (const item of [...this.#held.splice(0), ...await this.#claim(device)]) items.push({ body: item.body, key: item.edit.key, at: item.edit.at });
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
    clearTimeout(this.#scanTimer);
    // Nothing the tab keeps (the store, the channel, a lock wait) holds this session, its doc or its owner after this.
    this.#unlisten();
    this.#unlisten = () => {};
    this.#more = null;
    publishKept(this.docId, this, null);
    publishWaiting(this.docId, this, false);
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

/** Whether a kept write is one a paste made: every item it adds lies in the paste's span of its doc. */
function pasted(body: EditBody, pastes: readonly PasteRecord[]): boolean {
  const within = (span: PasteSpan | undefined) => {
    if (!span || !body.update) return false;
    const { from, to } = Y.parseUpdateMeta(body.update);
    if (to.size === 0) return false;
    for (const [client, end] of to) if (client !== span.client || (from.get(client) ?? 0) < span.from || end > span.to) return false;
    return true;
  };
  return pastes.some((paste) => within(body.kind === 'note' ? paste.note : body.payload === undefined ? undefined : paste.payloads[body.payload]));
}
