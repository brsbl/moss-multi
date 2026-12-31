// For tests: an in-memory server behind the NotesRemote interface, so a test can change her side at any point inside a
// pass and run thousands of passes in seconds. Its push merges by line, as the real one merges by passage: where the
// pushed change and a change already on the server touch the same lines, the server keeps its own and the hunk fails.
// As the real one, it answers a push, a suggestion or a create sent again under its op id as it did the first time.
import { CliError } from '../errors.ts';
import { parseMoss } from '../moss-format.ts';
import { merge3 } from './lines.ts';
import type { Created, NotesRemote, RemoteDoc, Suggested } from './remote.ts';
import type { PushResponse } from '@moss-multi/protocol/push';

export type ServerPoint = 'after-export' | 'before-push' | 'after-push' | 'before-suggest' | 'after-suggest' | 'before-create' | 'after-create' | 'before-rename';

export interface MemoryDoc {
  id: string;
  title: string;
  text: string;
  createdAt: number;
  updatedAt: number;
}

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
  hook?: (point: ServerPoint, docId: string) => void;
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
      doc.text = next;
      doc.updatedAt = this.#clock++;
    }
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
    if (a.kind !== kind) throw new CliError(1, 'op-reused', 409);
    this.replays++;
    return a.v as never;
  }

  remote(): NotesRemote {
    const conv = (file: string) => parseMoss(file.replace(/\r\n?/g, '\n')).clean;
    const live = (id: string) => this.docs.get(id) ?? null;
    const rows = (docs: Iterable<MemoryDoc>) => new Map([...docs].map((d): [string, RemoteDoc] => [d.id, { id: d.id, title: d.title, createdAt: d.createdAt, updatedAt: d.updatedAt }]));
    return {
      docs: async () => rows(this.docs.values()),
      changed: async (since) => ({ docs: rows([...this.docs.values()].filter((d) => since === null || d.updatedAt >= since)), next: this.#clock }),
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
        this.docs.set(id, { id, title, text: conv(input.markdown), createdAt: at, updatedAt: at });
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
        let failed: string[] = [];
        if (doc.text === base) doc.text = next;
        else {
          const { M, groups } = merge3(base, doc.text, next);
          doc.text = M;
          failed = groups.map((g) => g.t.join('\n'));
        }
        doc.updatedAt = this.#clock++;
        const v: PushResponse = { ok: true, mode: 'edit', applied: 1, failedHunks: failed };
        this.ops.set(op, { kind: 'push', v });
        this.hook?.('after-push', id);
        return v;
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
