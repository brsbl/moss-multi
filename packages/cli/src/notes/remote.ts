// What the notes sync asks of the server, over the REST API only. Every call is one of the CLI's own (api.ts); the
// conversion is cached by its input, since a write-back check and the next file save ask for the same text.
import { createHash } from 'node:crypto';
import type { PushResponse } from '@moss-multi/protocol/push';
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
}

export interface Suggested {
  id: string | null;
  /** Why no suggestion holds the file's version, when none does. */
  why: string;
}

export interface NotesRemote {
  /** Every live note the sync's key can open, by id. */
  docs(): Promise<Map<string, RemoteDoc>>;
  /** The note's markdown; null when it is gone (deleted, or never there). */
  export(id: string): Promise<string | null>;
  /** Creates the note under id from a moss file; answers its export. */
  create(id: string, input: { markdown: string; comments?: Record<string, unknown> }): Promise<string>;
  push(id: string, base: string, next: string): Promise<PushResponse>;
  /** The change from base to next as one suggestion. */
  suggest(id: string, base: string, next: string): Promise<Suggested>;
  /** Ids of the note's open suggestions. */
  open(id: string): Promise<Set<string>>;
  withdraw(id: string, sid: string): Promise<void>;
  /** Open suggestions made since at that were not open before: one a crash left without its answer. */
  madeSince(id: string, before: Set<string>, at: number): Promise<string[]>;
  rename(id: string, title: string): Promise<void>;
  convert(file: string, moss: boolean): Promise<string>;
  comment(id: string, text: string, quote?: string): Promise<string | null>;
  comments(id: string): Promise<CommentRow[]>;
  resolveComment(id: string, cid: string): Promise<void>;
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** A rate limit stops the pass where it is; nothing about the note is recorded, so the next pass redoes it. */
function limited(response: PushResponse): PushResponse {
  if (!response.ok && response.reason === 'rate-limited') throw new RateLimited(response.retryAfterSec ?? 60);
  return response;
}

const gone = (error: unknown) => error instanceof CliError && error.status === 404;
const rethrowLimit = (error: unknown) => {
  if (error instanceof CliError && error.status === 429) throw new RateLimited(60);
  throw error;
};

export function restRemote(client: Api, cacheSize = 2000): NotesRemote {
  const converted = new Map<string, string>();
  const decoder = new TextDecoder();
  return {
    async docs() {
      const rows = await client.listDocs().catch(rethrowLimit);
      return new Map(rows.map((row) => [row.id, { id: row.id, title: row.title, createdAt: row.createdAt ?? 0, updatedAt: row.updatedAt, ...(typeof (row as { leftAt?: unknown }).leftAt === 'number' ? { leftAt: (row as { leftAt?: number }).leftAt } : {}) }]));
    },
    async export(id) {
      try {
        return decoder.decode(await client.content(id));
      } catch (error) {
        if (gone(error)) return null;
        return rethrowLimit(error);
      }
    },
    async create(id, input) {
      const made = await client.create({ id, markdown: input.markdown, titleLine: true, ...(input.comments ? { comments: input.comments } : {}) }).catch(rethrowLimit);
      return made.content ?? decoder.decode(await client.content(id));
    },
    async push(id, base, next) {
      return limited(await client.push(id, { newText: next, baseHash: sha(base), baseText: base }));
    },
    async suggest(id, base, next) {
      const v = limited(await client.push(id, { newText: next, baseHash: sha(base), baseText: base, suggest: true, force: true }));
      if (!v.ok) return { id: null, why: pushRefusal(v) };
      if (v.mode !== 'suggest') return { id: null, why: 'the server took it as an edit' };
      // A suggestion the server already marks out of date cannot be accepted: withdrawn at once, and listed instead.
      const row = (await client.suggestions(id).catch(rethrowLimit)).find((s) => s.id === v.suggestionId);
      if (!row || row.outdated) {
        if (row) await client.withdrawSuggestion(id, v.suggestionId).catch(() => undefined);
        return { id: null, why: 'the server marked the suggestion out of date at once' };
      }
      return { id: v.suggestionId, why: '' };
    },
    async open(id) {
      try {
        return new Set((await client.suggestions(id)).map((s) => s.id));
      } catch (error) {
        if (gone(error)) return new Set();
        return rethrowLimit(error);
      }
    },
    async madeSince(id, before, at) {
      const rows = await client.suggestions(id).catch((error) => (gone(error) ? [] : rethrowLimit(error)));
      return rows.filter((s) => !before.has(s.id) && s.createdAt >= at - 60_000).map((s) => s.id);
    },
    async withdraw(id, sid) {
      await client.withdrawSuggestion(id, sid).catch((error) => (gone(error) || (error instanceof CliError && error.status === 409) ? undefined : rethrowLimit(error)));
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
      if (converted.size > cacheSize) converted.delete(converted.keys().next().value!);
      return out;
    },
    async comment(id, text, quote) {
      const cid = 'sync-' + sha(id + text + String(Date.now())).slice(0, 24);
      try {
        const made = await client.comment(id, { id: cid, text, ...(quote ? { anchor: { quote } } : {}) });
        return made.id;
      } catch (error) {
        if (error instanceof CliError && error.status === 429) throw new RateLimited(60);
        // An anchor the server cannot place: the entry goes on the note as a whole.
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
