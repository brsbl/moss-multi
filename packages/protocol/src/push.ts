// The CLI push contract (A§17): POST /api/docs/:id/push. Glyphdown's shape, so its pure merge half carries over.
import { MARKDOWN_MAX_BYTES, STATE_CAP_BYTES, STRUCT_CAP, TEXT_CHAR_CAP } from './limits.ts';
import type { DocLimit } from './sync.ts';

/** An op id a client chooses for a push or a create: 8 to 128 letters, digits, `-` and `_`. */
export const OP_ID = /^[A-Za-z0-9_-]{8,128}$/;

export interface PushRequest {
  newText: string;
  /** sha-256 hex of the pulled base text. */
  baseHash: string;
  /** Sent again when the server's base cache misses. */
  baseText?: string;
  /** Land the change as a pending suggestion. */
  suggest?: boolean;
  /** Push even when the change deletes most of the doc. */
  force?: boolean;
  /**
   * The client's id for this push, 8 to 128 of `A-Za-z0-9_-`: sent again under the same id, a push that landed is
   * answered as it was and lands nothing more. The same id with another request is refused (`op-reused`); once its
   * stored answer has expired, the request is answered `op-done` and is not run again.
   */
  opId?: string;
  /**
   * Moss's own files (comments.md §13): `newText` keeps its `%%m:` markers, `comments` is the note's comments.json and
   * `baseComments` the one both sides last agreed on. The server merges them into the note's comments in the push's
   * own write and answers with `moss`. Not with `suggest`.
   */
  comments?: Record<string, unknown>;
  baseComments?: Record<string, unknown>;
  /** `newText` is clean text whose markers come with a later push: no new thread is made from this one. */
  deferNew?: boolean;
}

/**
 * A note in moss's own files (comments.md §13): the export with its `%%m:` markers, its comments.json, the clean export
 * (the next push's base) and that export's sha-256 hex. A thread whose words are gone carries `detached` and `quote`.
 */
export interface MossFiles {
  text: string;
  comments: Record<string, Record<string, unknown>>;
  base: string;
  contentHash: string;
}

export type PushResponse =
  /**
   * `moss`: the note's files after a push that carried comments; left out of a replayed answer once the note moved on.
   * `held`: comments the file has that the server could not take (not moss's shape, past the comment cap, or holding a
   * picture), each left as it is on the server and kept in `moss.comments` as the file has it.
   */
  | { ok: true; mode: 'edit'; applied: number; failedHunks: string[]; moss?: MossFiles; held?: { id: string; reason: 'invalid' | 'too-long' | 'picture' }[] }
  /** The change landed as an open suggestion; `failedHunks` were left out of it. */
  | { ok: true; mode: 'suggest'; suggestionId: string; failedHunks?: string[] }
  | { ok: false; reason: 'degenerate'; deletedRatio: number }
  | { ok: false; reason: 'base-missing' }
  /** The op id was already used for another request, or by someone else: nothing landed. */
  | { ok: false; reason: 'op-reused' }
  /** The request under this op id already succeeded, and its answer has expired: it is not run again. Read the note. */
  | { ok: false; reason: 'op-done' }
  /** The result would differ from the merged file somewhere (the converter cannot store a block exactly): nothing landed. */
  | { ok: false; reason: 'push-unverified'; message: string }
  /** The suggestion ingest refused the change (a cap, or a change a suggestion cannot hold): nothing was suggested. */
  | { ok: false; reason: 'suggest-refused'; message: string }
  /** The push would take the note past `limit` (A§5.1), or its body passes the transport bound (`markdown`): nothing landed. */
  | { ok: false; reason: 'too-large'; limit?: PushLimit; message?: string }
  /** Over a rate, or (with `message`) a table row someone is in: nothing landed; send it again after `retryAfterSec`. */
  | { ok: false; reason: 'forbidden' | 'rate-limited'; retryAfterSec?: number; message?: string };

/** Which limit a refused push or create met: one of the note's (A§5.1), or the markdown a request may carry. */
export type PushLimit = DocLimit | 'markdown';

/** 1020000 as 1,020,000, without Intl. */
const thousands = (n: number): string => {
  const digits = String(n);
  let out = '';
  for (let i = 0; i < digits.length; i += 1) out += (i > 0 && (digits.length - i) % 3 === 0 ? ',' : '') + digits[i];
  return out;
};

/** What the CLI says, after "too large: ", when a write meets a limit. */
export const LIMIT_WORDS: Record<PushLimit, string> = {
  text: `a note holds at most ${thousands(TEXT_CHAR_CAP)} characters of text (1.02 million), and this would pass that`,
  structure: `a note holds at most ${thousands(STRUCT_CAP)} pieces of structure (every line, list item and table cell, and its `
    + 'past edits), and this would pass that; split it into smaller notes',
  state: `a note stores at most ${Math.floor(STATE_CAP_BYTES / 1_000_000)} MB, and this would pass that`,
  markdown: `a note's markdown can be at most ${MARKDOWN_MAX_BYTES / (1024 * 1024)} MB in one push or create`,
};

/** CLI exit codes (A§17). */
export const EXIT = { ok: 0, other: 1, failedHunks: 2, degenerate: 3 } as const;
