// What the notes sync asks of the server, over the REST API only. Every call is one of the CLI's own (api.ts); the
// conversion is cached by its input, since a write-back check and the next file save ask for the same text. A push,
// a suggestion and a create carry the op id the sync kept before sending them, so one sent again is answered as it
// was the first time.
import { createHash } from 'node:crypto';
import type { MossFiles, PushResponse } from '@moss-multi/protocol/push';
import { type Api, type CommentRow, pushRefusal } from '../api.ts';
import { CliError } from '../errors.ts';
import { RateLimited } from '../sync.ts';

export interface RemoteDoc {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** When the app last said she left the note, from a server that announces it. */
  leftAt?: number;
  /** When a comment on it last changed, apart from updatedAt; absent when none has. */
  commentsAt?: number;
}

export interface Suggested {
  id: string | null;
  /** Why no suggestion holds the file's version, when none does. */
  why: string;
  /** The suggestion holds only part of the change: some of it did not fit. */
  partial?: boolean;
}

/** A note made under its id: the created revision's export, and whether the create had been sent before. */
export interface Created {
  content: string;
  replayed: boolean;
}

export interface NotesRemote {
  /** Every live note the sync's key can open, by id. */
  docs(): Promise<Map<string, RemoteDoc>>;
  /** The notes whose content changed since `since` (all of them when null), and the value to send next. */
  changed(since: number | null): Promise<{ docs: Map<string, RemoteDoc>; next: number }>;
  /** One note's row, read live (its title and its copy's epoch); null when it is gone. */
  doc(id: string): Promise<RemoteDoc | null>;
  /** The note's markdown; null when it is gone (deleted, or never there). */
  export(id: string): Promise<string | null>;
  /** Creates the note under id from a moss file; 'taken' when the id is another note's. */
  create(id: string, input: { markdown: string; comments?: Record<string, unknown> }, op: string): Promise<Created | 'taken'>;
  push(id: string, base: string, next: string, op: string): Promise<PushResponse>;
  /**
   * A push carrying moss's own files (comments.md §13): next keeps its markers, comments is the file's comments.json and
   * baseComments the one both sides last agreed on. deferNew: next is clean text, so no new thread is made from it.
   */
  pushMoss(id: string, input: MossPush): Promise<PushResponse>;
  /** The note in moss's own files; null when it is gone. */
  moss(id: string): Promise<MossFiles | null>;
  /** The change from base to next as one suggestion. */
  suggest(id: string, base: string, next: string, op: string): Promise<Suggested>;
  rename(id: string, title: string): Promise<void>;
  convert(file: string, moss: boolean): Promise<string>;
  comment(id: string, text: string, quote?: string): Promise<string | null>;
  comments(id: string): Promise<CommentRow[]>;
  resolveComment(id: string, cid: string): Promise<void>;
}

export interface MossPush {
  base: string;
  next: string;
  comments: Record<string, unknown>;
  baseComments: Record<string, unknown>;
  op: string;
  deferNew?: boolean;
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** A rate limit stops the pass where it is; nothing about the note is recorded, so the next pass redoes it. */
function limited(response: PushResponse): PushResponse {
  if (!response.ok && response.reason === 'rate-limited') throw new RateLimited(response.retryAfterSec ?? 60);
  return response;
}

const gone = (error: unknown) => error instanceof CliError && error.status === 404;
const rethrowLimit = (error: unknown) => {
  if (error instanceof CliError && error.status === 429) throw new RateLimited(error.retryAfterSec ?? 60);
  throw error;
};

const rowOf = (row: { id: string; title: string; createdAt?: number; updatedAt: number; leftAt?: unknown; commentsAt?: unknown }): RemoteDoc => ({
  id: row.id, title: row.title, createdAt: row.createdAt ?? 0, updatedAt: row.updatedAt, ...(typeof row.leftAt === 'number' ? { leftAt: row.leftAt } : {}),
  ...(typeof row.commentsAt === 'number' ? { commentsAt: row.commentsAt } : {}),
});

/** The conversion cache holds at most this many bytes of answers. */
export const CONVERT_CACHE_BYTES = 16 * 1024 * 1024;

export function restRemote(client: Api, cacheBytes = CONVERT_CACHE_BYTES): NotesRemote {
  const converted = new Map<string, string>();
  let held = 0;
  const decoder = new TextDecoder();
  return {
    async docs() {
      const rows = await client.listDocs().catch(rethrowLimit);
      return new Map(rows.map((row) => [row.id, rowOf(row)]));
    },
    async changed(since) {
      const listed = await client.listDocsSince(since).catch(rethrowLimit);
      return { docs: new Map(listed.docs.map((row) => [row.id, rowOf(row)])), next: listed.next };
    },
    async doc(id) {
      try {
        return rowOf(await client.docRow(id));
      } catch (error) {
        if (gone(error)) return null;
        return rethrowLimit(error);
      }
    },
    async export(id) {
      try {
        return decoder.decode(await client.content(id));
      } catch (error) {
        if (gone(error)) return null;
        return rethrowLimit(error);
      }
    },
    async create(id, input, op) {
      try {
        const made = await client.create({ id, opId: op, markdown: input.markdown, titleLine: true, ...(input.comments ? { comments: input.comments } : {}) });
        if (made.doc.id !== id) throw new CliError(1, 'the app made the note under another id');
        if (made.content === undefined) throw new CliError(1, 'the app no longer holds what it first answered for this note');
        return { content: made.content, replayed: made.replayed === true };
      } catch (error) {
        if (error instanceof CliError && error.status === 409 && /id-taken|already exists/.test(error.message)) return 'taken';
        return rethrowLimit(error);
      }
    },
    async push(id, base, next, op) {
      return limited(await client.push(id, { newText: next, baseHash: sha(base), baseText: base, opId: op }));
    },
    async pushMoss(id, input) {
      try {
        return limited(await client.push(id, {
          newText: input.next, baseHash: sha(input.base), baseText: input.base, opId: input.op, comments: input.comments, baseComments: input.baseComments,
          ...(input.deferNew ? { deferNew: true } : {}),
        }));
      } catch (error) {
        // The note cannot hold the push's comments (comment-cap, too-many-markers): refused whole, nothing landed.
        if (error instanceof CliError && (error.status === 409 || error.status === 413)) return { ok: false, reason: 'too-large', message: error.message };
        return rethrowLimit(error);
      }
    },
    async moss(id) {
      try {
        return await client.moss(id);
      } catch (error) {
        if (gone(error)) return null;
        return rethrowLimit(error);
      }
    },
    async suggest(id, base, next, op) {
      const v = limited(await client.push(id, { newText: next, baseHash: sha(base), baseText: base, suggest: true, force: true, opId: op }));
      if (!v.ok) return { id: null, why: pushRefusal(v) };
      if (v.mode !== 'suggest') return { id: null, why: 'the app found nothing to suggest' };
      // A suggestion the server already marks out of date cannot be accepted: withdrawn at once, and the note stops.
      const row = (await client.suggestions(id).catch(rethrowLimit)).find((s) => s.id === v.suggestionId);
      if (!row || row.outdated) {
        if (row) await client.withdrawSuggestion(id, v.suggestionId).catch(() => undefined);
        return { id: null, why: 'the app marked the suggestion out of date at once' };
      }
      return { id: v.suggestionId, why: '', partial: (v.failedHunks ?? []).length > 0 };
    },
    async rename(id, title) {
      await client.rename(id, title).catch(rethrowLimit);
    },
    async convert(file, moss) {
      const key = (moss ? 'm' : 'p') + sha(file);
      const hit = converted.get(key);
      if (hit !== undefined) {
        converted.delete(key);
        converted.set(key, hit);
        return hit;
      }
      const out = await client.convert(file, moss).catch(rethrowLimit);
      converted.set(key, out);
      held += out.length;
      // The oldest answers go once the cache holds more than its bytes.
      for (const [k, v] of converted) {
        if (held <= cacheBytes || converted.size === 1) break;
        converted.delete(k);
        held -= v.length;
      }
      return out;
    },
    async comment(id, text, quote) {
      const cid = 'sync-' + sha(id + text + String(Date.now())).slice(0, 24);
      try {
        const made = await client.comment(id, { id: cid, text, ...(quote ? { anchor: { quote } } : {}) });
        return made.id;
      } catch (error) {
        if (error instanceof CliError && error.status === 429) throw new RateLimited(error.retryAfterSec ?? 60);
        if (quote) return this.comment(id, text);
        return null;
      }
    },
    async comments(id) {
      try {
        return await client.comments(id);
      } catch (error) {
        if (gone(error)) return [];
        return rethrowLimit(error);
      }
    },
    async resolveComment(id, cid) {
      await client.resolveComment(id, cid).catch((error) => (gone(error) ? undefined : rethrowLimit(error)));
    },
  };
}
