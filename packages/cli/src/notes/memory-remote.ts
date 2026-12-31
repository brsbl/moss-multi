// For tests: an in-memory server behind the NotesRemote interface, so a test can change her side at any point inside a
// pass and run thousands of passes in seconds. Its push merges by line, as the real one merges by passage: where the
// pushed change and a change already on the server touch the same lines, the server keeps its own and the hunk fails.
// As the real one, it answers a push, a suggestion or a create sent again under its op id as it did the first time.
// Comments are moss's comments.json entries by id, merged record by record against the agreed copy, and their markers
// move with the text; an entry with a picture is held: left as it is and named.
import { createHash } from 'node:crypto';
import { markerMatches } from '@moss-multi/protocol/title-line';
import { CliError } from '../errors.ts';
import { type Marker, parseMoss, remapMarkers } from '../moss-format.ts';
import { serverForm, stable } from './comments.ts';
import { merge3 } from './lines.ts';
import type { Created, NotesRemote, RemoteDoc, Suggested } from './remote.ts';
import type { MossFiles, PushResponse } from '@moss-multi/protocol/push';

export type ServerPoint = 'after-export' | 'before-push' | 'after-push' | 'before-suggest' | 'after-suggest' | 'before-create' | 'after-create' | 'before-rename';

export interface MemoryDoc {
  id: string;
  title: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  /** comments.json as the server would export it, and its markers' places in text. */
  comments?: Record<string, Record<string, unknown>>;
  markers?: Marker[];
  /** When a comment last changed, apart from updatedAt, as the server lists it. */
  commentsAt?: number;
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** text without its markers, and where they were. */
function split(text: string): { clean: string; markers: Marker[] } {
  const markers: Marker[] = [];
  let clean = '';
  let last = 0;
  for (const match of markerMatches(text)) {
    clean += text.slice(last, match.index);
    markers.push({ at: clean.length, token: match.token });
    last = match.index + match.token.length;
  }
  return serverForm(clean + text.slice(last), markers);
}

/** The doc's files in moss's form. */
function filesOf(doc: MemoryDoc): MossFiles {
  let text = '';
  let last = 0;
  for (const marker of [...(doc.markers ?? [])].sort((a, b) => a.at - b.at)) {
    text += doc.text.slice(last, marker.at) + marker.token;
    last = marker.at;
  }
  return { text: text + doc.text.slice(last), comments: structuredClone(doc.comments ?? {}), base: doc.text, contentHash: sha(doc.text) };
}

const hasPicture = (entry: unknown) => !!entry && typeof entry === 'object' && ('imageUrl' in entry || 'imageUrls' in entry);

type Answer = { kind: 'push'; v: PushResponse } | { kind: 'suggest'; v: Suggested } | { kind: 'create'; v: Created };

export class MemoryServer {
  docs = new Map<string, MemoryDoc>();
  /** Ids no new note may take (a note in the Trash, say). */
  taken = new Set<string>();
  suggestions = new Map<string, { id: string; docId: string; next: string; open: boolean; createdAt: number }>();
  comments = new Map<string, { id: string; docId: string; text: string; resolved: boolean }>();
  /** Answers by op id, for requests that changed something. */
  ops = new Map<string, Answer>();
  /** Requests answered from ops, for tests. */
  replays = 0;
  /** For tests: op ids whose answers are no longer kept; sent again, a push under one is answered op-done. */
  spent = new Set<string>();
  hook?: (point: ServerPoint, docId: string) => void;
  /**
   * For tests: the Markdown form the server's converter writes, and the form its export of an edited note takes. A
   * push whose text is in neither (a file's own spelling) is refused, as the real server refuses one it would store
   * differently.
   */
  spell?: (text: string) => string;
  exportForm?: (text: string) => string;
  /** For tests: each suggestion keeps only part of what was sent. */
  partialSuggestions = false;
  #n = 0;
  #clock = 1;

  /** Everything on the server, to be put back with restore. */
  snapshot(): string {
    return JSON.stringify({ docs: [...this.docs], taken: [...this.taken], suggestions: [...this.suggestions], comments: [...this.comments], ops: [...this.ops], n: this.#n, clock: this.#clock });
  }

  restore(snap: string): void {
    const s = JSON.parse(snap) as { docs: [string, MemoryDoc][]; taken: string[]; suggestions: [string, never][]; comments: [string, never][]; ops: [string, Answer][]; n: number; clock: number };
    this.docs = new Map(s.docs);
    this.taken = new Set(s.taken);
    this.suggestions = new Map(s.suggestions);
    this.comments = new Map(s.comments);
    this.ops = new Map(s.ops);
    this.#n = s.n;
    this.#clock = s.clock;
  }

  /** Her edit in the app, straight on the server. */
  her(docId: string, change: (text: string) => string): void {
    const doc = this.docs.get(docId);
    if (!doc) return;
    const next = change(doc.text);
    if (next !== doc.text) {
      if (doc.markers) doc.markers = remapMarkers(doc.markers, doc.text, next);
      doc.text = next;
      doc.updatedAt = this.#clock++;
    }
  }

  /** Her comment in the app on the first place quote appears; false when it does not. */
  herComment(docId: string, id: string, text: string, quote: string): boolean {
    const doc = this.docs.get(docId);
    const at = doc?.text.indexOf(quote) ?? -1;
    if (!doc || at < 0) return false;
    doc.comments = { ...doc.comments, [id]: { text, createdAt: 1, updatedAt: 1, source: 'user' } };
    doc.commentsAt = this.#clock++;
    doc.markers = [...(doc.markers ?? []), { at, token: '%%m:' + id + ':start%%' }, { at: at + quote.length, token: '%%m:' + id + ':end%%' }];
    return true;
  }

  /** Everything in her list: the open suggestions' texts and the open comments. */
  listText(docId?: string): string {
    const out: string[] = [];
    for (const s of this.suggestions.values()) if (s.open && (!docId || s.docId === docId)) out.push(s.next);
    for (const c of this.comments.values()) if (!c.resolved && (!docId || c.docId === docId)) out.push(c.text);
    return out.join('\n');
  }

  #replay<K extends Answer['kind']>(op: string, kind: K): Extract<Answer, { kind: K }>['v'] | null {
    const a = this.ops.get(op);
    if (!a) return null;
    if (this.spent.has(op) && a.kind === 'push') {
      this.replays++;
      return { ok: false, reason: 'op-done' } as never;
    }
    if (a.kind !== kind) throw new CliError(1, 'op-reused', 409);
    this.replays++;
    return a.v as never;
  }

  remote(): NotesRemote {
    const conv = (file: string) => {
      const note = parseMoss(file.replace(/\r\n?/g, '\n'));
      const clean = serverForm(note.clean, note.markers).clean;
      return this.spell ? this.spell(clean) : clean;
    };
    const unverified = (clean: string): PushResponse | null => {
      if (!this.spell) return null;
      const form = this.exportForm ?? ((t: string) => t);
      return form(this.spell(clean)) === form(clean) ? null : { ok: false, reason: 'push-unverified', message: 'a block would be stored differently' } as PushResponse;
    };
    const live = (id: string) => this.docs.get(id) ?? null;
    const rows = (docs: Iterable<MemoryDoc>) => new Map([...docs].map((d): [string, RemoteDoc] => [d.id, { id: d.id, title: d.title, createdAt: d.createdAt, updatedAt: d.updatedAt, ...(d.commentsAt ? { commentsAt: d.commentsAt } : {}) }]));
    return {
      docs: async () => rows(this.docs.values()),
      doc: async (id) => (this.docs.has(id) ? rows([this.docs.get(id)!]).get(id)! : null),
      changed: async (since) => ({ docs: rows([...this.docs.values()].filter((d) => since === null || d.updatedAt >= since || (d.commentsAt ?? 0) >= since)), next: this.#clock }),
      export: async (id) => {
        const doc = live(id);
        const text = doc ? doc.text : null;
        if (doc) this.hook?.('after-export', id);
        return text;
      },
      create: async (id, input, op) => {
        this.hook?.('before-create', id);
        const again = this.#replay(op, 'create');
        if (again) return { ...again, replayed: true };
        if (this.docs.has(id) || this.taken.has(id)) return 'taken';
        const title = parseMoss(input.markdown).title ?? 'Untitled';
        const at = this.#clock++;
        const note = parseMoss(input.markdown.replace(/\r\n?/g, '\n'));
        const comments = Object.fromEntries(Object.entries(input.comments ?? {}).filter(([, entry]) => !hasPicture(entry))) as Record<string, Record<string, unknown>>;
        this.docs.set(id, { id, title, text: conv(input.markdown), createdAt: at, updatedAt: at, comments, markers: note.markers.filter((mk) => mk.token.slice(4, mk.token.lastIndexOf(':')).split(',').every((cid) => cid in comments)) });
        const made = { content: conv(input.markdown), replayed: false };
        this.ops.set(op, { kind: 'create', v: made });
        this.hook?.('after-create', id);
        return made;
      },
      push: async (id, base, next, op) => {
        this.hook?.('before-push', id);
        const again = this.#replay(op, 'push');
        if (again) return again;
        const doc = live(id);
        if (!doc) return { ok: false, reason: 'forbidden' };
        const refused = unverified(next);
        if (refused) return refused;
        let failed: string[] = [];
        const before = doc.text;
        if (doc.text === base) doc.text = next;
        else {
          const { M, groups } = merge3(base, doc.text, next);
          doc.text = M;
          failed = groups.map((g) => g.t.join('\n'));
        }
        if (doc.markers) doc.markers = remapMarkers(doc.markers, before, doc.text);
        doc.updatedAt = this.#clock++;
        const v: PushResponse = { ok: true, mode: 'edit', applied: 1, failedHunks: failed };
        this.ops.set(op, { kind: 'push', v });
        this.hook?.('after-push', id);
        return v;
      },
      pushMoss: async (id, input) => {
        this.hook?.('before-push', id);
        const again = this.#replay(input.op, 'push');
        if (again) {
          const doc = live(id);
          return again.ok && again.mode === 'edit' && doc && again.moss?.contentHash === sha(doc.text) ? { ...again, moss: filesOf(doc) } : { ...again, moss: undefined };
        }
        const doc = live(id);
        if (!doc) return { ok: false, reason: 'forbidden' };
        const pushed = split(input.next);
        const refused = unverified(pushed.clean);
        if (refused) return refused;
        let failed: string[] = [];
        const before = doc.text;
        if (doc.text === input.base) doc.text = pushed.clean;
        else {
          const { M, groups } = merge3(input.base, doc.text, pushed.clean);
          doc.text = M;
          failed = groups.map((g) => g.t.join('\n'));
        }
        let markers = remapMarkers(doc.markers ?? [], before, doc.text);
        const comments = { ...doc.comments };
        const held: { id: string; reason: 'picture' }[] = [];
        const ids = (token: string) => token.trim().slice(4, token.trim().lastIndexOf(':')).split(',');
        for (const [cid, entry] of Object.entries(input.comments)) {
          if (hasPicture(entry)) {
            held.push({ id: cid, reason: 'picture' });
            continue;
          }
          const was = input.baseComments[cid];
          if (comments[cid] && was !== undefined && stable(was) === stable(comments[cid]) && stable(entry) !== stable(was)) comments[cid] = entry as Record<string, unknown>;
          else if (!comments[cid] && was === undefined && !input.deferNew) {
            comments[cid] = entry as Record<string, unknown>;
            markers = [...markers.filter((m) => !ids(m.token).includes(cid)), ...remapMarkers(pushed.markers.filter((m) => ids(m.token).includes(cid)), pushed.clean, doc.text)];
          }
        }
        // A thread gone from a readable file is gone; an empty file drops nothing.
        if (Object.keys(input.comments).length) {
          for (const cid of Object.keys(input.baseComments)) {
            if (!(cid in input.comments) && comments[cid] && stable(comments[cid]) === stable(input.baseComments[cid])) {
              delete comments[cid];
              markers = markers.filter((m) => !ids(m.token).includes(cid));
            }
          }
        }
        if (stable(comments) !== stable(doc.comments ?? {})) doc.commentsAt = this.#clock++;
        doc.comments = comments;
        doc.markers = markers;
        doc.updatedAt = this.#clock++;
        // The answer places each held comment where the push had it, and any comment its markers cover with it.
        const heldIds = new Set(held.map((h) => h.id));
        const withHeldIds = new Set(pushed.markers.flatMap((m) => (ids(m.token).some((cid) => heldIds.has(cid)) ? ids(m.token) : [])));
        const covers = (m: Marker) => ids(m.token).some((cid) => withHeldIds.has(cid));
        const files = filesOf({ ...doc, markers: [...markers.filter((m) => !covers(m)), ...remapMarkers(pushed.markers.filter(covers), pushed.clean, doc.text)] });
        for (const h of held) files.comments[h.id] = input.comments[h.id] as Record<string, unknown>;
        const v: PushResponse = { ok: true, mode: 'edit', applied: 1, failedHunks: failed, moss: files, ...(held.length ? { held } : {}) };
        this.ops.set(input.op, { kind: 'push', v: { ...v, moss: { ...files, text: '', comments: {}, base: '' } } });
        this.hook?.('after-push', id);
        return v;
      },
      moss: async (id) => {
        const doc = live(id);
        return doc ? filesOf(doc) : null;
      },
      suggest: async (id, _base, next, op): Promise<Suggested> => {
        this.hook?.('before-suggest', id);
        const again = this.#replay(op, 'suggest');
        if (again) return again;
        const sid = 'sg' + ++this.#n;
        this.suggestions.set(sid, { id: sid, docId: id, next, open: true, createdAt: Date.now() });
        const v: Suggested = { id: sid, why: '', ...(this.partialSuggestions ? { partial: true } : {}) };
        this.ops.set(op, { kind: 'suggest', v });
        this.hook?.('after-suggest', id);
        return v;
      },
      rename: async (id, title) => {
        this.hook?.('before-rename', id);
        const doc = live(id);
        if (doc) doc.title = title;
      },
      convert: async (file) => conv(file),
      comment: async (id, text) => {
        const cid = 'cm' + ++this.#n;
        this.comments.set(cid, { id: cid, docId: id, text, resolved: false });
        return cid;
      },
      comments: async (id) => [...this.comments.values()].filter((c) => c.docId === id).map((c) => ({ id: c.id, parentId: null, author: { id: 'a', name: 'sync', type: 'agent' as const }, text: c.text, quote: null, status: null, resolved: c.resolved, createdAt: 0 })),
      resolveComment: async (_id, cid) => {
        const c = this.comments.get(cid);
        if (c) c.resolved = true;
      },
    };
  }
}
