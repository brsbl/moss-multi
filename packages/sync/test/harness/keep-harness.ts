// Test-only helpers for the keep-rule harness tests (docs/ARCHITECTURE.md §10.12): a doc socket that names its editor
// window (or comes as an outdated tab), a pane that binds Lexical to such a socket, Lexical edits by the text they
// touch, and readers of the tables the keep rule stores.
import { $getRoot, $isElementNode, $isTextNode, type LexicalEditor, type LexicalNode, type TextNode } from 'lexical';
import { onTestFinished } from 'vitest';
import * as Y from 'yjs';
import { CUSTOM_PREFIX, encodePartyPrincipal, TRUSTED, type ServerEvent } from '@moss-multi/protocol/sync';
import { sha256Hex } from '../../src/doc/bases.ts';
import { exportDocMarkdown } from '../../src/server-doc.ts';
import { releaseHomes } from '../../src/keep-rule.ts';
import { bindLexical, openDoc, start, TestClient, type Backing, type BoundLexical, type Opened, type Who } from './do-harness.ts';
import { LiveClient, syncAll } from './live-client.ts';
import { serverEnds } from './workerd.ts';

let sockets = 0;

/** How a socket comes in: the editor window it serves, the window it replaces, or as an outdated tab. */
export interface Door {
  window?: string;
  retires?: string;
  /** The Worker's trusted header for a protocol-2 bundle let in only to hand back its text. */
  handback?: boolean;
}

/** A WebSocket upgrade through the DO's own fetch, as connect() does, with the window on the socket's URL. */
export async function connectWindow(opened: Opened, who: Who, door: Door = {}, doc?: Y.Doc): Promise<TestClient> {
  sockets += 1;
  const headers = new Headers({ upgrade: 'websocket' });
  headers.set(TRUSTED.principal, encodePartyPrincipal({ id: who.id ?? `keeper-${sockets}`, kind: who.kind ?? 'user', name: who.name ?? `Keeper ${sockets}` }));
  headers.set(TRUSTED.role, who.role ?? 'editor');
  headers.set(TRUSTED.session, who.session ?? `keep-session-${sockets}`);
  headers.set(TRUSTED.resolvedAt, String(Date.now()));
  if (door.handback) headers.set(TRUSTED.handback, '1');
  const params = new URLSearchParams({ _pk: `keep-${sockets}` });
  if (door.window) params.set('window', door.window);
  if (door.retires) params.set('retires', door.retires);
  const made = serverEnds.length;
  const response = await opened.dobj.fetch(new Request(`https://doc.test/parties/doc-d-o/${opened.backing.docId}?${params.toString()}`, { headers }));
  if (response.status !== 101) throw new Error(`upgrade answered ${response.status}: ${await response.text()}`);
  const socket = serverEnds[made];
  if (!socket) throw new Error('the upgrade made no socket pair');
  return new TestClient(opened, socket, doc);
}

/** An editor window: its own Y.Doc across reconnects, a Lexical binding on it, and one named window id. */
export class Pane {
  readonly doc = new Y.Doc();
  readonly lexical: BoundLexical;
  socket!: TestClient;

  private constructor(public opened: Opened, readonly who: Who, readonly window: string) {
    this.lexical = bindLexical(this.doc);
  }

  static async open(opened: Opened, who: Who, window: string): Promise<Pane> {
    const pane = new Pane(opened, who, window);
    await pane.attach();
    return pane;
  }

  get editor(): LexicalEditor {
    return this.lexical.editor;
  }

  /** A fresh socket for the same window over the same doc (a reconnect), then the first sync. */
  async attach(opened = this.opened, door: Omit<Door, 'window'> = {}): Promise<void> {
    this.opened = opened;
    this.socket = await connectWindow(opened, this.who, { window: this.window, ...door }, this.doc);
    this.#released = 0;
    await this.socket.hello();
    await this.sync();
  }

  /** The instance after a wake, for a socket that survived it. */
  rebind(opened: Opened): void {
    this.opened = opened;
    this.socket.opened = opened;
  }

  async up(): Promise<void> {
    this.lexical.flush();
    await this.socket.push();
  }

  async down(): Promise<void> {
    await this.socket.pump();
    this.lexical.flush();
  }

  async sync(): Promise<void> {
    await this.up();
    await this.down();
  }

  /** The positions the server marked to this window, oldest first. */
  marks(): number[] {
    return this.socket.events.flatMap((event) => (event.t === 'mark' ? [event.n] : []));
  }

  #released = 0;

  /** What the window does with each release the server sent it since the last call: copies from now on, then seen. */
  async release(): Promise<void> {
    const releases = this.socket.events.flatMap((event) => (event.t === 'release' ? [event] : []));
    for (const event of releases.slice(this.#released)) {
      releaseHomes(this.doc, event.homes);
      await this.seen(event.n);
    }
    this.#released = releases.length;
  }

  /** The window's receipt for a mark (the newest it was sent by default). */
  async seen(n = this.marks().at(-1) ?? 0): Promise<void> {
    await this.socket.deliver(CUSTOM_PREFIX + JSON.stringify({ t: 'seen', n }));
  }

  text(): string {
    return this.lexical.text();
  }

  markdown(): string {
    return exportDocMarkdown(this.doc);
  }
}

export function edit(editor: LexicalEditor, fn: () => void): void {
  editor.update(fn, { discrete: true });
}

/** The first text node whose text holds `needle`. */
export function $textWith(needle: string): TextNode {
  const find = (node: LexicalNode): TextNode | null => {
    if ($isTextNode(node)) return node.getTextContent().includes(needle) ? node : null;
    if ($isElementNode(node)) {
      for (const child of node.getChildren()) {
        const found = find(child);
        if (found) return found;
      }
    }
    return null;
  };
  const found = find($getRoot());
  if (!found) throw new Error(`no text node holds "${needle}"`);
  return found;
}

/** The nearest ancestor of `node` (itself excluded) whose type `test` accepts. */
export function $ancestor(node: LexicalNode, test: (type: string) => boolean): LexicalNode {
  for (let at: LexicalNode | null = node.getParent(); at; at = at.getParent()) if (test(at.getType())) return at;
  throw new Error(`no ancestor of ${node.getType()} passes the test`);
}

/** Types `text` right after `needle`, in the text node that holds it. */
export function typeAfter(editor: LexicalEditor, needle: string, text: string): void {
  edit(editor, () => {
    const node = $textWith(needle);
    node.spliceText(node.getTextContent().indexOf(needle) + needle.length, 0, text);
  });
}

/** What a deleter removes: the line, the list item or the table row that holds `needle`. */
export type Unit = 'line' | 'list item' | 'table row';

export function removeHolding(editor: LexicalEditor, needle: string, unit: Unit = 'line'): void {
  edit(editor, () => {
    const node = $textWith(needle);
    if (unit === 'line') node.getTopLevelElementOrThrow().remove();
    else if (unit === 'list item') $ancestor(node, (type) => type === 'listitem').remove();
    else $ancestor(node, (type) => /row/i.test(type)).remove();
  });
}

export function editorText(editor: LexicalEditor): string {
  editor.update(() => {}, { discrete: true });
  return editor.getEditorState().read(() => $getRoot().getTextContent());
}

const tableExists = (backing: Backing, table: string): boolean =>
  backing.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table).length > 0;

/** Rows of `table`, 0 when the table does not exist. */
export function rowCount(backing: Backing, table: string): number {
  return tableExists(backing, table) ? Number(backing.query<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)[0]!.n) : 0;
}

/** The bytes stored in `table`'s data column. */
export function storedBytes(backing: Backing, table: string): number {
  return tableExists(backing, table) ? Number(backing.query<{ n: number | null }>(`SELECT sum(length(data)) AS n FROM ${table}`)[0]!.n ?? 0) : 0;
}

export function metaOf(backing: Backing, key: string): string | null {
  return tableExists(backing, 'meta') ? (backing.query<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)[0]?.value ?? null) : null;
}

export interface SkeletonRow {
  client: number;
  clock: number;
  died: number;
  at: number;
  deleter: string | null;
  window: string | null;
}

export function skeletonRows(backing: Backing): SkeletonRow[] {
  return tableExists(backing, 'keep_skeletons') ? backing.query<SkeletonRow>('SELECT client, clock, died, at, deleter, window FROM keep_skeletons ORDER BY at') : [];
}

export interface WindowRow {
  id: string;
  principal: string;
  seen: number;
  open: number;
  dropped_at: number | null;
}

export function windowRows(backing: Backing): WindowRow[] {
  return tableExists(backing, 'keep_windows') ? backing.query<WindowRow>('SELECT id, principal, seen, open, dropped_at FROM keep_windows ORDER BY id') : [];
}

/** Every block (a text type in a sequence, at any depth) whose text holds `needle`, outermost first. */
export function blocksHolding(doc: Y.Doc, needle: string): Y.Item[] {
  const out: Y.Item[] = [];
  const walk = (type: Y.XmlText) => {
    for (let item = type._start; item; item = item.right) {
      if (item.deleted || !(item.content instanceof Y.ContentType) || !(item.content.type instanceof Y.XmlText)) continue;
      const inner = item.content.type;
      if (inner.toString().includes(needle)) out.push(item);
      walk(inner);
    }
  };
  walk(doc.get('root', Y.XmlText));
  return out;
}

export type KeptEvent = Extract<ServerEvent, { t: 'kept-words' }>;

export const keptEvents = (client: TestClient): KeptEvent[] => client.events.filter((event): event is KeptEvent => event.t === 'kept-words');

export const refusals = (client: TestClient): ServerEvent[] => client.events.filter((event) => event.t === 'write-refused');

export const ADA = { id: 'ada', name: 'Ada', role: 'editor' };
export const BEN = { id: 'ben', name: 'Ben', role: 'editor' };
export const ADA_REVIEWER = { id: 'ada', role: 'editor' as const };
export const AGENT = { id: 'agent-1', name: 'Scribe' };

export async function settle(...clients: LiveClient[]): Promise<void> {
  await syncAll(...clients);
  await syncAll(...clients);
}

export interface Room {
  opened: Opened;
  ada: LiveClient;
  ben: LiveClient;
  others: LiveClient[];
}

/** A note made from `markdown`, with Ada, Ben and `others` connected and synced. */
export async function room(markdown: string, ...others: Who[]): Promise<Room> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada', markdown });
  const ada = await LiveClient.open(opened, ADA);
  const ben = await LiveClient.open(opened, BEN);
  const rest: LiveClient[] = [];
  for (const who of others) rest.push(await LiveClient.open(opened, who));
  onTestFinished(() => {
    for (const client of [ada, ben, ...rest]) client.dispose();
  });
  await settle(ada, ben, ...rest);
  return { opened, ada, ben, others: rest };
}

/** The markdown without the paragraph (or line) that holds `needle`. */
export const without = (markdown: string, needle: string): string =>
  markdown.split('\n\n').filter((part) => !part.includes(needle)).join('\n\n');

/** An agent's push of a rewrite of the note as the server holds it now: direct, or as a suggestion. */
export async function agentPush(opened: Opened, newText: (pulled: string) => string, suggest = false) {
  const pulled = await opened.dobj.exportMarkdown();
  return opened.dobj.push({
    newText: newText(pulled), baseHash: await sha256Hex(pulled), baseText: pulled, force: true, suggest, authorName: AGENT.name,
    reviewer: { id: AGENT.id, role: suggest ? ('suggester' as const) : ('editor' as const) },
    actor: { kind: 'agent', principalId: AGENT.id, sessionId: null, shareToken: null },
  });
}

/** Ada previews and accepts suggestion `id`. */
export async function accept(opened: Opened, id: string) {
  const preview = await opened.dobj.previewSuggestion({ id, reviewer: ADA_REVIEWER });
  if (!preview.ok || !('hunks' in preview)) throw new Error(`no preview: ${JSON.stringify(preview)}`);
  return opened.dobj.acceptSuggestion({ id, reviewer: ADA_REVIEWER, previewHash: preview.hash, digest: preview.digest });
}

/** An agent's push as a suggestion, accepted by Ada. */
export async function suggestAndAccept(opened: Opened, newText: (pulled: string) => string): Promise<void> {
  const pushed = await agentPush(opened, newText, true);
  if (!pushed.ok || !('suggestionId' in pushed) || typeof pushed.suggestionId !== 'string') throw new Error(`no suggestion: ${JSON.stringify(pushed)}`);
  const accepted = await accept(opened, pushed.suggestionId);
  if (!accepted.ok) throw new Error(`not accepted: ${JSON.stringify(accepted)}`);
}
