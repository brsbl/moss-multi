// Decorator payload docs (A§10.10; docs/design/registers.md), Yjs-level with no Lexical: each code, HTML or formula
// block's text is a Y.Text in its own Y.Doc keyed by the block's `__regId` (a chart's or sketch's fields a Y.Map),
// held beside the note's doc. This module holds them (PayloadDocs), carries them over a doc socket (PayloadSync) and
// gives the body one Cmd+Z stack across the note's undo manager and each payload's (BodyUndo).
import { Observable } from 'lib0/observable';
import * as Y from 'yjs';
import { MAP_REGISTERS } from './map-codecs.ts';
import { RedoSlices } from './redo-slices.ts';
import {
  decodePayloadFrame, encodePayloadFrame, PAYLOAD_STEP1, PAYLOAD_STEP2, PAYLOAD_UPDATE,
} from '@moss-multi/protocol/sync';

/** The register fields, by node type (A§10.10): text payloads, one Y.Text each. */
export const REGISTER_FIELDS: Readonly<Record<string, string>> = {
  'code-block': '__code', 'html-block': '__rawHtml', formula: '__formula',
};

/** Whether nodes of `type` keep their payload in a payload doc: a text payload, or a compound one (T3.3, map-codecs.ts). */
export const isPayloadType = (type: string): boolean => Object.hasOwn(REGISTER_FIELDS, type) || Object.hasOwn(MAP_REGISTERS, type);

/** A payload id: 128 random bits, since knowing an id is what lets an element name its payload. */
export function newPayloadId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The payload's one shared type. */
export const PAYLOAD_TEXT = 'payload';

/** Origin of state a payload doc loads from storage or a source; never sent, never undoable. */
export const PAYLOAD_LOADED = Symbol('moss-multi:payload-loaded');

export const payloadText = (doc: Y.Doc): Y.Text => doc.getText(PAYLOAD_TEXT);

/** A compound payload's one shared type. */
export const PAYLOAD_MAP = 'payload-map';

export const payloadMap = (doc: Y.Doc): Y.Map<unknown> => doc.getMap(PAYLOAD_MAP);

/** Writes a payload's first value into an empty doc: text, or a compound payload's encoded keys. */
export function seedPayload(doc: Y.Doc, value: string | ReadonlyMap<string, unknown>, origin: unknown): void {
  doc.transact(() => {
    if (typeof value === 'string') payloadText(doc).insert(0, value);
    else for (const [key, entry] of value) payloadMap(doc).set(key, entry);
  }, origin);
}

/** The payload ids the live elements of a note's tree name, as NameIndex files them. */
export function namedPayloadIds(doc: Y.Doc): Set<string> {
  const ids = new Set<string>();
  const visit = (type: Y.XmlText | Y.XmlElement): void => {
    if (type instanceof Y.XmlElement) {
      const id: unknown = type.getAttribute('__regId');
      if (isPayloadType(String(type.getAttribute('__type'))) && typeof id === 'string' && id) ids.add(id);
    }
    for (let item = type._start; item; item = item.right) {
      const child = item.deleted || !(item.content instanceof Y.ContentType) ? null : item.content.type;
      if (child instanceof Y.XmlText || child instanceof Y.XmlElement) visit(child);
    }
  };
  const root = doc.share.get('root');
  if (root instanceof Y.XmlText) visit(root);
  return ids;
}

/** A changed id: the elements naming it that the batch added, each with its transaction's origin. */
interface Change {
  added: Map<Y.XmlElement, unknown>;
}

/**
 * id → the live elements naming it, from each transaction's own structs: the elements it integrated (and the `__regId`
 * and `__type` attributes it set or removed) and the ones it deleted, including every element inside a deleted or
 * recreated paragraph or container (Yjs deletes a subtree item by item). `take()` returns the ids changed since the
 * last call; an index that does not `record` keeps none. The tree a doc already holds is indexed once, unrecorded.
 */
export class NameIndex {
  readonly live = new Map<string, Set<Y.XmlElement>>();
  readonly #ids = new WeakMap<Y.XmlElement, string>();
  #changed = new Map<string, Change>();

  constructor(doc: Y.Doc, private readonly ignore: unknown, private readonly record = true) {
    const root = doc.share.get('root');
    if (root instanceof Y.XmlText) this.#scan(root);
    doc.on('afterTransaction', (transaction: Y.Transaction) => this.#index(doc, transaction));
  }

  #scan(type: Y.XmlText | Y.XmlElement): void {
    if (type instanceof Y.XmlElement) this.#set(type, false, null);
    const children = type instanceof Y.XmlText ? type.toDelta().map((op: { insert?: unknown }) => op.insert) : type.toArray();
    for (const child of children) if (child instanceof Y.XmlText || child instanceof Y.XmlElement) this.#scan(child);
  }

  named(id: string): boolean {
    return (this.live.get(id)?.size ?? 0) > 0;
  }

  take(): Map<string, Change> {
    const out = this.#changed;
    this.#changed = new Map();
    return out;
  }

  #index(doc: Y.Doc, transaction: Y.Transaction): void {
    const origin = transaction.origin;
    const record = this.record && origin !== this.ignore;
    transaction.afterState.forEach((after, client) => {
      const before = transaction.beforeState.get(client) ?? 0;
      if (after === before) return;
      const structs = doc.store.clients.get(client) ?? [];
      for (let i = Y.findIndexSS(structs, before); i < structs.length; i++) {
        const struct = structs[i];
        if (!(struct instanceof Y.Item) || struct.deleted) continue;
        if (struct.content instanceof Y.ContentType && struct.content.type instanceof Y.XmlElement) {
          this.#set(struct.content.type, record, origin);
        } else if (naming(struct)) {
          this.#set(struct.parent as Y.XmlElement, record, origin);
        }
      }
    });
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
      if (!(struct instanceof Y.Item)) return;
      if (struct.content instanceof Y.ContentType && struct.content.type instanceof Y.XmlElement) {
        this.#drop(struct.content.type, record);
      } else if (naming(struct)) {
        // A removed `__regId` or `__type` (a replaced one is also re-filed above, to the same effect).
        this.#set(struct.parent as Y.XmlElement, record, origin);
      }
    });
  }

  #note(id: string, record: boolean): Change | undefined {
    if (!record) return undefined;
    let change = this.#changed.get(id);
    if (!change) this.#changed.set(id, (change = { added: new Map() }));
    return change;
  }

  /** Files a live element under its current id (moving it if its id changed). */
  #set(element: Y.XmlElement, record: boolean, origin: unknown): void {
    const attr: unknown = element.getAttribute('__regId');
    const id = isPayloadType(String(element.getAttribute('__type'))) && typeof attr === 'string' && attr ? attr : undefined;
    const previous = this.#ids.get(element);
    if (previous === id) {
      if (id === undefined || this.live.get(id)?.has(element)) return;
    } else if (previous !== undefined) {
      this.#drop(element, record);
    }
    if (id === undefined) return;
    let set = this.live.get(id);
    if (!set) this.live.set(id, (set = new Set()));
    this.#note(id, record)?.added.set(element, origin);
    set.add(element);
    this.#ids.set(element, id);
  }

  #drop(element: Y.XmlElement, record: boolean): void {
    const id = this.#ids.get(element);
    const set = id === undefined ? undefined : this.live.get(id);
    if (!set?.has(element)) return;
    this.#note(id!, record);
    set.delete(element);
    this.#ids.delete(element);
    if (!set.size) this.live.delete(id!);
  }
}

/** An attribute item that decides what a live element names: its `__regId` or its `__type`. */
function naming(struct: Y.Item): boolean {
  return (struct.parentSub === '__regId' || struct.parentSub === '__type') && struct.parent instanceof Y.XmlElement && !struct.parent._item?.deleted;
}


/** `fresh`: minted here this moment, so no one else has anything of it to ask for. */
type HoldListener = (id: string, doc: Y.Doc, fresh: boolean) => void;

/**
 * The payload docs held beside one note doc. A client holds one per id its tree names (and its own new ones); a server
 * mirror holds the ones it reads, loaded from `load`. Docs are destroyed with the note's doc, never replaced.
 */
export class PayloadDocs {
  readonly docs = new Map<string, Y.Doc>();
  readonly #listeners = new Set<HoldListener>();

  constructor(
    /** A held doc's starting state (the DocDO mirror reads named payloads); null for none. */
    private readonly load?: (id: string) => Uint8Array | null,
    /** Ids a source knows beyond the held ones (withheld payloads), so an import never reuses one. */
    private readonly known?: (id: string) => boolean,
  ) {}

  get(id: string): Y.Doc | undefined {
    return this.docs.get(id);
  }

  hold(id: string, fresh = false): Y.Doc {
    let doc = this.docs.get(id);
    if (doc) return doc;
    doc = new Y.Doc({ guid: id });
    const state = fresh ? null : this.load?.(id);
    if (state) Y.applyUpdate(doc, state, PAYLOAD_LOADED);
    this.docs.set(id, doc);
    for (const listener of [...this.#listeners]) listener(id, doc, fresh);
    return doc;
  }

  has(id: string): boolean {
    return this.docs.has(id) || (this.known?.(id) ?? false);
  }

  /** Calls `listener` for every doc held from now on; returns the unsubscriber. */
  onHold(listener: HoldListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  readonly #awaited = new Set<string>();
  readonly #arrivals = new Set<(id: string) => void>();

  /** True while a synced payload's state has not arrived from the server yet; its field is read-only meanwhile. */
  awaiting(id: string): boolean {
    return this.#awaited.has(id);
  }

  /** Marks `id` as asked for (its sync sent a step 1). */
  await(id: string): void {
    this.#awaited.add(id);
  }

  /** `id`'s state arrived. */
  arrived(id: string): void {
    if (this.#awaited.delete(id)) for (const listener of [...this.#arrivals]) listener(id);
  }

  onArrive(listener: (id: string) => void): () => void {
    this.#arrivals.add(listener);
    return () => this.#arrivals.delete(listener);
  }

  destroy(): void {
    this.#listeners.clear();
    this.#arrivals.clear();
    for (const doc of this.docs.values()) doc.destroy();
    this.docs.clear();
  }
}

const hosts = new WeakMap<Y.Doc, PayloadDocs>();

/** The payload docs of a note doc: the session's for a live note, a fresh in-memory set otherwise. */
export function payloadDocsFor(root: Y.Doc): PayloadDocs {
  let host = hosts.get(root);
  if (!host) hosts.set(root, (host = new PayloadDocs()));
  return host;
}

/** Installs `host` as `root`'s payload docs (a session or a server mirror), before anything binds `root`. */
export function attachPayloadDocs(root: Y.Doc, host: PayloadDocs): PayloadDocs {
  hosts.set(root, host);
  return host;
}

export interface PayloadSyncOptions {
  /** Sends a frame on the doc socket; called only while `open()`. */
  send(frame: Uint8Array): void;
  open(): boolean;
  /** A local write to payload `id` (for the ack ledger). */
  wrote?(id: string, update: Uint8Array): void;
  /** The origin remote frames apply under, never sent back. */
  remote: unknown;
  /** The note doc whose tree names the payloads; without it every held payload's writes are resent. */
  note?: Y.Doc;
  /** Payload `id`'s unacked writes were set aside (true), or go out again (false). */
  parked?(id: string, parked: boolean): void;
}

/**
 * A client's half of payload sync on the doc socket. Local writes go out as payload updates while the socket is open;
 * on every connect and wake each held payload sends a step 1 and its pending writes as a step 2. The server answers a
 * step 1 only for a payload an element names, and fans out or reveals payloads itself.
 *
 * A payload this client minted that the server never saw named or served, and that the tree no longer names (made and
 * deleted offline), is not resent: the server would hold it as a withheld id this socket writes, and enough of them
 * close the socket (B036). Its writes are parked, and go out once an undo or a later update names it. A payload named
 * while connected, or one the server sent a frame of, is shared: a peer may hold it, so its writes always go out.
 */
export class PayloadSync {
  readonly #stops: (() => void)[] = [];
  readonly #names: NameIndex | null;
  /** Payloads minted here, until the tree names them while connected or the server sends a frame of theirs. */
  readonly #unsent = new Set<string>();
  readonly #parked = new Set<string>();
  #pending: (id: string) => Uint8Array | null = () => null;

  constructor(
    readonly host: PayloadDocs,
    private readonly options: PayloadSyncOptions,
  ) {
    const note = options.note;
    this.#names = note ? new NameIndex(note, null, false) : null;
    if (note) {
      // After every update listener, so the note's own frame (the element naming it) goes first.
      const onNoteWrites = () => {
        this.#share();
        if (this.#parked.size) this.#unpark();
      };
      note.on('afterAllTransactions', onNoteWrites);
      this.#stops.push(() => note.off('afterAllTransactions', onNoteWrites));
    }
    for (const [id, doc] of host.docs) this.#watch(id, doc);
    this.#stops.push(host.onHold((id, doc, fresh) => {
      this.#watch(id, doc);
      if (fresh) {
        if (this.#names && !(options.open() && this.#names.named(id))) this.#unsent.add(id);
        return;
      }
      host.await(id);
      if (options.open()) options.send(encodePayloadFrame(id, PAYLOAD_STEP1, Y.encodeStateVector(doc)));
    }));
  }

  #watch(id: string, doc: Y.Doc): void {
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === this.options.remote || origin === PAYLOAD_LOADED) return;
      this.options.wrote?.(id, update);
      if (this.#parked.has(id) && !this.#names?.named(id)) return;
      if (this.options.open()) this.#send(id, PAYLOAD_UPDATE, update);
    };
    doc.on('update', onUpdate);
    this.#stops.push(() => doc.off('update', onUpdate));
  }

  #send(id: string, step: number, update: Uint8Array): void {
    this.options.send(encodePayloadFrame(id, step, update));
    if (this.#names?.named(id)) this.#unsent.delete(id);
  }

  /** Minted payloads the tree names while the socket is open are shared: the server serves them to peers. */
  #share(): void {
    if (!this.#unsent.size || !this.options.open()) return;
    for (const id of [...this.#unsent]) if (this.#names?.named(id)) this.#unsent.delete(id);
  }

  /** On every connect, wake and resync: a step 1 per held payload, and what is still unacked as a step 2. */
  connected(pending: (id: string) => Uint8Array | null): void {
    this.#pending = pending;
    if (!this.options.open()) return;
    this.#share();
    for (const [id, doc] of this.host.docs) {
      this.options.send(encodePayloadFrame(id, PAYLOAD_STEP1, Y.encodeStateVector(doc)));
      if (this.#unsent.has(id) && !this.#names?.named(id)) {
        if (!this.#parked.has(id)) {
          this.#parked.add(id);
          this.options.parked?.(id, true);
        }
        continue;
      }
      this.resend(id, pending(id));
    }
  }

  /** Re-delivers a payload's unacked writes. */
  resend(id: string, update: Uint8Array | null): void {
    if (update && this.options.open()) this.#send(id, PAYLOAD_STEP2, update);
  }

  /** Parked payloads the tree names again, or no longer only this client's, go out. */
  #unpark(): void {
    for (const id of [...this.#parked]) {
      if (this.#unsent.has(id) && !this.#names?.named(id)) continue;
      this.#parked.delete(id);
      this.options.parked?.(id, false);
      this.resend(id, this.#pending(id));
    }
  }

  /** A payload frame from the server; false when `bytes` is not one. */
  receive(bytes: Uint8Array): boolean {
    const frame = decodePayloadFrame(bytes);
    if (!frame) return false;
    // The server never asks a client for a payload; its fan-out and reveals are updates.
    if (frame.step === PAYLOAD_STEP1) return true;
    // The server holds it beyond this client's writes: no longer only ours to set aside.
    this.#unsent.delete(frame.id);
    const doc = this.host.hold(frame.id);
    Y.applyUpdate(doc, frame.data, this.options.remote);
    // A step 2 answers this client's step 1; an update that integrates whole is a reveal's state or a first text.
    if (frame.step === PAYLOAD_STEP2 || (!doc.store.pendingStructs && !doc.store.pendingDs)) this.host.arrived(frame.id);
    if (this.#parked.has(frame.id)) this.#unpark();
    return true;
  }

  destroy(): void {
    for (const stop of this.#stops.splice(0)) stop();
  }
}

type StackEvent = 'stack-item-added' | 'stack-item-popped' | 'stack-cleared' | 'stack-item-updated';

/**
 * The action an edit belongs to: the Lexical update in flight, or the state it is committing (its update listeners,
 * where the binding writes the note). Outside an update an edit is its own step.
 */
export const lexicalAction = (editor: { _updating: boolean; _pendingEditorState: unknown; _editorState: unknown }) => (): unknown =>
  editor._updating ? (editor._pendingEditorState ?? editor._editorState) : null;

type StackItem = Y.UndoManager['undoStack'][number];

/** One Cmd+Z step: the stack items one action (a Lexical update) added, with the managers that hold them, in order. */
interface Step {
  entries: { manager: Y.UndoManager; item: StackItem }[];
  stamp: unknown;
  /** Where the caret was as the step began, and after its last edit (StepCarets). */
  before?: unknown;
  after?: unknown;
}

/**
 * The editor's caret around each step (T9.14), opaque to the stack: `before` as the edit that starts a step began,
 * `after` once each of its edits landed. Undo hands `restore` the first, redo the second, with the step's entries
 * and the ones replaying it added.
 */
export interface StepCarets {
  before(): unknown;
  after(): unknown;
  restore(caret: unknown, entries: Step['entries']): void;
}

/**
 * The body's one Cmd+Z stack (A§10.8): the note's UndoManager and one per held payload doc, since a Y.UndoManager
 * spans one doc. Each new tracked edit records the stack item it added, and undo and redo replay exactly those items
 * in that order: a step a peer emptied replays nothing rather than an older item of the same manager. As one
 * UndoManager over every doc would, edits within the root's capture window of the last one join its step, and so do
 * edits one action made in several docs (a setter and an attribute in one Lexical update, same `stamp`). A new edit
 * ends every redo chain. It stands in for the root UndoManager where the plugin expects one (undo, redo, the stacks'
 * lengths, the events).
 */
export class BodyUndo extends Observable<StackEvent> {
  readonly managers: Y.UndoManager[] = [];
  readonly undone: Step[] = [];
  readonly redone: Step[] = [];
  #replaying = false;
  /** The items undo or redo adds to the opposite stacks while replaying a step. */
  #replayed: Step['entries'] = [];
  /** When the last tracked edit landed, in any doc. */
  #lastChange = 0;
  /** Open holds: while any is, every tracked edit joins the last step. */
  #holds = 0;
  /** Set by the editor that owns the stack; without it steps keep no caret. */
  carets: StepCarets | null = null;

  constructor(
    readonly root: Y.UndoManager,
    /** Identifies the action an edit belongs to; null when every edit is its own step. */
    private readonly stamp: () => unknown = () => null,
  ) {
    super();
    this.track(root);
  }

  /** Payload managers track this origin. */
  trackPayload(doc: Y.Doc, origin: unknown, captureTimeout: number): Y.UndoManager {
    const manager = new Y.UndoManager([payloadText(doc), payloadMap(doc)], { trackedOrigins: new Set([origin]), captureTimeout });
    this.track(manager);
    return manager;
  }

  track(manager: Y.UndoManager): void {
    this.managers.push(manager);
    manager.on('stack-item-added', (event: { type: 'undo' | 'redo'; stackItem: StackItem }) => {
      if (this.#replaying) this.#replayed.push({ manager, item: event.stackItem });
      else if (event.type === 'undo') this.#added(manager, event.stackItem);
      this.emit('stack-item-added', [event, this]);
    });
    manager.on('stack-item-updated', (event: { type: 'undo' | 'redo' }) => {
      if (!this.#replaying && event.type === 'undo') {
        this.#lastChange = Date.now();
        const last = this.undone.at(-1);
        if (last && this.carets) last.after = this.carets.after();
      }
      this.emit('stack-item-updated', [event, this]);
    });
    manager.on('stack-item-popped', (event: unknown) => this.emit('stack-item-popped', [event, this]));
  }

  #added(manager: Y.UndoManager, item: StackItem): void {
    const now = Date.now();
    const stamp = this.stamp();
    const last = this.undone.at(-1);
    this.redone.length = 0;
    if (last && (this.#holds > 0 || (stamp !== null && last.stamp === stamp) || now - this.#lastChange < this.root.captureTimeout)) {
      last.entries.push({ manager, item });
      last.stamp = stamp;
      if (this.carets) last.after = this.carets.after();
    } else {
      this.undone.push({ entries: [{ manager, item }], stamp, before: this.carets?.before(), after: this.carets?.after() });
      for (const other of this.managers) if (other !== manager) other.stopCapturing();
    }
    this.#lastChange = now;
    for (const other of this.managers) if (other !== manager && other.redoStack.length) other.clear(false, true);
  }

  /**
   * Until the returned release runs, every tracked edit joins the last step, however long after it lands: a large
   * paste lands in batches, one undo step (T3.S6). The note's manager also joins the edit to its last stack item, as
   * if within its capture window, unless capturing stopped: redoing a step of hundreds of items held the tab.
   */
  hold(): () => void {
    this.#holds += 1;
    if (this.root.lastChange > 0) this.root.lastChange = Date.now();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#holds -= 1;
    };
  }

  /**
   * Where an edit about to land falls (T9.13): `push` ends the current step first, so the edit starts the next one;
   * `merge` keeps the step open for it however long after it lands. A held step stays one either way.
   */
  boundary(kind: 'push' | 'merge'): void {
    if (this.#holds > 0) return;
    if (kind === 'push') {
      this.stopCapturing();
      return;
    }
    if (this.root.lastChange === 0 || this.undone.length === 0) return;
    const now = Date.now();
    this.root.lastChange = now;
    this.#lastChange = now;
  }

  /** True while undo or redo replays a step: the stack items its managers add then are no new edit. */
  get replaying(): boolean {
    return this.#replaying;
  }

  get undoStack(): readonly Step[] {
    return this.undone;
  }

  get redoStack(): readonly Step[] {
    return this.redone;
  }

  canUndo(): boolean {
    return this.undone.length > 0;
  }

  canRedo(): boolean {
    return this.redone.length > 0;
  }

  undo(): unknown {
    return this.#step(this.undone, this.redone, 'undo');
  }

  redo(): unknown {
    return this.#step(this.redone, this.undone, 'redo');
  }

  /**
   * Redoes the top step in slices when it is `stamp`'s (T3.S6): `next` redoes the next slice of its note's stack item
   * (its payload items whole, in order), and `finish`, once `done`, makes the slices one step again. Each slice is a
   * Yjs redo, so the steps after it in the redo chain still follow what it restores. Null when the top step is not.
   */
  redoInSlices(stamp: unknown): SlicedRedo | null {
    const step = this.redone.at(-1);
    if (!step || step.stamp !== stamp) return null;
    this.redone.pop();
    this.stopCapturing();
    const queue = step.entries.map(({ manager, item }) => {
      if (manager !== this.root) return { manager, item, slices: null };
      const at = manager.redoStack.lastIndexOf(item);
      if (at >= 0) manager.redoStack.splice(at, 1);
      return { manager, item, slices: at >= 0 ? new RedoSlices(manager, item) : null };
    });
    const replayed: Step['entries'] = [];
    const replay = (manager: Y.UndoManager, item: StackItem) => {
      this.#replaying = true;
      this.#replayed = [];
      try {
        replayOnly(manager, 'redo', item);
      } finally {
        replayed.push(...this.#replayed);
        this.#replaying = false;
        this.#replayed = [];
      }
    };
    const advance = (blocks: number, bytes: number): number | null => {
      while (queue.length) {
        const head = queue[0];
        if (!head.slices) {
          queue.shift();
          // A note item no longer on its stack (a peer emptied it) replays nothing, as #step would.
          if (head.manager !== this.root) replay(head.manager, head.item);
          continue;
        }
        const slice = head.slices.next(blocks, bytes);
        if (head.slices.done) queue.shift();
        if (!slice) continue;
        head.manager.redoStack.push(slice.item);
        replay(head.manager, slice.item);
        return slice.blocks;
      }
      return null;
    };
    let finished = false;
    return {
      get done() {
        return queue.length === 0;
      },
      next: (blocks, bytes) => advance(blocks, bytes) ?? 0,
      finish: () => {
        if (finished) return;
        finished = true;
        while (advance(Infinity, Infinity) !== null) {
          // the rest at once
        }
        if (replayed.length === 0) return;
        const entries = mergeReplayed(replayed);
        this.undone.push({ entries, stamp: step.stamp, before: step.before, after: step.after });
        this.#replaying = true;
        try {
          this.emit('stack-item-added', [{ type: 'undo', stackItem: entries.at(-1)!.item }, this]);
        } finally {
          this.#replaying = false;
        }
        this.carets?.restore(step.after, [...step.entries, ...entries]);
      },
    };
  }

  stopCapturing(): void {
    for (const manager of this.managers) manager.stopCapturing();
    this.#lastChange = 0;
  }

  clear(clearUndo = true, clearRedo = true): void {
    for (const manager of this.managers) manager.clear(clearUndo, clearRedo);
    if (clearUndo) this.undone.length = 0;
    if (clearRedo) this.redone.length = 0;
    this.emit('stack-cleared', [{ undoStackCleared: clearUndo, redoStackCleared: clearRedo }]);
  }

  override destroy(): void {
    for (const manager of this.managers) manager.destroy();
    this.managers.length = 0;
    super.destroy();
  }

  /** Pops steps until one has something to replay (a peer may have emptied another's). */
  #step(from: Step[], to: Step[], kind: 'undo' | 'redo'): unknown {
    this.stopCapturing();
    this.#replaying = true;
    let replayed: { step: Step; entries: Step['entries']; first: unknown } | null = null;
    try {
      while (from.length) {
        const step = from.pop()!;
        this.#replayed = [];
        let first: unknown = null;
        for (const { manager, item } of kind === 'undo' ? [...step.entries].reverse() : step.entries) {
          const done = replayOnly(manager, kind, item);
          first ??= done;
        }
        if (this.#replayed.length) {
          // Undo replays a step backwards, so the items it adds are in reverse; redo replays them forwards.
          const entries = kind === 'undo' ? this.#replayed.reverse() : this.#replayed;
          to.push({ entries, stamp: step.stamp, before: step.before, after: step.after });
          replayed = { step, entries, first };
          break;
        }
        // Spent with nothing to replay: her undo of a kept block's first property, which every copy keeps (T9.57).
        if (first != null) break;
      }
    } finally {
      this.#replaying = false;
      this.#replayed = [];
    }
    if (!replayed) return null;
    const { step, entries, first } = replayed;
    this.carets?.restore(kind === 'undo' ? step.before : step.after, [...step.entries, ...entries]);
    return first;
  }
}

/** A step redone a slice at a time (BodyUndo.redoInSlices). */
export interface SlicedRedo {
  readonly done: boolean;
  /** Redoes the next slice, up to `blocks` blocks and about `bytes` bytes; returns the blocks it redid. */
  next(blocks: number, bytes: number): number;
  /** Redoes whatever is left at once, and makes the slices one undo step. */
  finish(): void;
}

/**
 * The stack items a sliced redo added, one per slice, merged into one per manager, as one Yjs transaction would have
 * made them: undo then deletes the whole paste in one transaction. Items not on top of their stack stay apart.
 */
function mergeReplayed(entries: Step['entries']): Step['entries'] {
  const byManager = new Map<Y.UndoManager, StackItem[]>();
  for (const { manager, item } of entries) {
    const items = byManager.get(manager);
    if (items) items.push(item);
    else byManager.set(manager, [item]);
  }
  const merged: Step['entries'] = [];
  for (const [manager, items] of byManager) {
    const stack = manager.undoStack;
    const top = stack.slice(-items.length);
    if (items.length < 2 || top.length !== items.length || top.some((item, i) => item !== items[i])) {
      merged.push(...items.map((item) => ({ manager, item })));
      continue;
    }
    const Item = items[0].constructor as new (deletions: StackItem['deletions'], insertions: StackItem['insertions']) => StackItem;
    const one = new Item(Y.mergeDeleteSets(items.map((item) => item.deletions)), Y.mergeDeleteSets(items.map((item) => item.insertions)));
    items[0].meta.forEach((value, key) => one.meta.set(key, value));
    stack.splice(stack.length - items.length, items.length, one);
    merged.push({ manager, item: one });
  }
  return merged;
}

/**
 * Undoes or redoes `item` alone: Y.UndoManager pops past items that change nothing, which would replay an older item
 * from another step, so the items around it are set aside while it runs.
 */
function replayOnly(manager: Y.UndoManager, kind: 'undo' | 'redo', item: StackItem): StackItem | null {
  const name = kind === 'undo' ? 'undoStack' : 'redoStack';
  const stack = manager[name];
  const at = stack.lastIndexOf(item);
  if (at < 0) return null;
  const alone = [item];
  manager[name] = alone;
  try {
    return kind === 'undo' ? manager.undo() : manager.redo();
  } finally {
    // Popped, whether or not it changed anything; otherwise it stays where it was.
    if (!alone.length) stack.splice(at, 1);
    manager[name] = stack;
  }
}
