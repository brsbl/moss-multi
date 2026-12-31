// A push's comments (comments.md §13): the file's comments.json against the one both sides last agreed on, merged
// record by record into the doc's comments in the push's own serialized write. Only the fields moss's comments.json
// defines are read. A change one side made goes to the other; when both changed a comment's words, the doc's stay and
// the file's are kept beside them as a reply; words the file changed on a comment the doc no longer has go in as a new
// comment on the same passage. A kept comment's id is fixed by the comment and its words (a second one when that id holds
// other words), so a push sent again adds nothing. A thread the file dropped is resolved, never erased, unless the doc
// changed it since; a reply the file dropped is deleted only when it is the pusher's own and unchanged. A comments.json
// with no comments drops nothing, and a comment the server cannot take (`held`) is neither changed nor dropped. Moss
// deleting a thread's first comment moves its first reply up under the thread's id: that is read as such, and both stay.
import { coerceSidecar, type CommentSource, type SidecarEntry } from './comments.ts';

/** A comment the doc holds, as the merge reads it. */
export interface LiveComment {
  text: string;
  parentId?: string;
  resolved: boolean;
  author: string;
}

/** Who pushed: their principal, and whether the file's `source` stands (a person's own sync) or every comment is theirs as an agent. */
export interface Pusher {
  id: string;
  keepsSource: boolean;
}

export type PlannedComment =
  /** A new thread, on the file's markers for `passage` (its own id, or the thread whose passage it takes over). */
  | { kind: 'root'; id: string; entry: SidecarEntry; passage: string }
  | { kind: 'reply'; id: string; entry: SidecarEntry; parentId: string }
  | { kind: 'edit'; id: string; text: string }
  | { kind: 'resolve'; id: string; resolved: boolean; by: CommentSource }
  /** A reply the file dropped, the pusher's own and unchanged in the doc. */
  | { kind: 'remove'; id: string };

/**
 * The id of the comment that keeps `text`, the file's words for comment `id`: given by the caller, from a hash of both
 * and `n`, the try (0 first; the next when that id already holds other words).
 */
export type KeptId = (id: string, text: string, n: number) => string;

/** How many ids a kept comment tries before its words are taken as already there. */
const KEPT_TRIES = 4;

/**
 * What the push does to the doc's comments. `file` and `base` are coerced comments.json maps; `live` the doc's records.
 * Every new record is the pusher's, its times no later than `now` (seconds). With `deferNew` (a push of clean text, whose
 * markers come with a later save), no new thread is made: one waits for the push that carries its markers. `held`: ids the
 * file has that the server cannot take, left as they are.
 */
export function planFileComments(
  file: ReadonlyMap<string, SidecarEntry>, base: ReadonlyMap<string, SidecarEntry>, live: ReadonlyMap<string, LiveComment>,
  pusher: Pusher, kept: KeptId, now: number, options: { deferNew?: boolean; held?: ReadonlySet<string> } = {},
): PlannedComment[] {
  const held = options.held ?? new Set<string>();
  // Moss deleting a thread's first comment: its first reply, gone from the file, is now the thread under the root's id.
  const promoted = new Set<string>();
  const repliesOf = new Map<string, string[]>();
  for (const [id, entry] of base) if (entry.parentId) repliesOf.set(entry.parentId, [...(repliesOf.get(entry.parentId) ?? []), id]);
  const asFile = new Map(file);
  for (const [id, entry] of file) {
    const before = base.get(id);
    if (entry.parentId || !before || before.parentId || entry.text === before.text) continue;
    const reply = (repliesOf.get(id) ?? []).find((other) => !file.has(other) && base.get(other)!.text === entry.text && base.get(other)!.createdAt === entry.createdAt);
    if (!reply) continue;
    promoted.add(reply);
    asFile.set(id, { ...entry, text: before.text });
  }
  file = asFile;
  const own = (entry: SidecarEntry, text = entry.text): SidecarEntry => {
    const out: SidecarEntry = {
      text,
      createdAt: Math.min(entry.createdAt, now),
      updatedAt: Math.min(entry.updatedAt, now),
      source: pusher.keepsSource ? entry.source : 'agent',
    };
    if (entry.resolvedAt !== undefined) {
      out.resolvedAt = Math.min(entry.resolvedAt, now);
      out.resolvedBy = pusher.keepsSource ? (entry.resolvedBy ?? entry.source) : 'agent';
    }
    if (entry.quote !== undefined) out.quote = entry.quote;
    return out;
  };
  /** The thread a file comment is in: its root's id, following parentId through the file. */
  const fileRoot = (id: string): string => {
    let at = id;
    for (let hops = 0; hops < 64; hops += 1) {
      const parent = file.get(at)?.parentId;
      if (!parent || !file.has(parent)) return parent && !file.has(parent) ? parent : at;
      at = parent;
    }
    return at;
  };
  /** The doc's thread root for an id it holds, or null. */
  const liveRoot = (id: string): string | null => {
    const comment = live.get(id);
    if (!comment) return null;
    return comment.parentId && live.get(comment.parentId) && !live.get(comment.parentId)!.parentId ? comment.parentId : comment.parentId ? null : id;
  };
  const out: PlannedComment[] = [];
  const taken = new Set<string>();
  // What the file dropped since the agreed copy, first, so a kept comment can see what stays. An empty file drops nothing,
  // so the doc's copy is written back.
  const removing = new Set<string>();
  const resolving: PlannedComment[] = [];
  if (file.size || held.size) {
    const newReplies = new Set<string>();
    for (const [id, comment] of live) if (comment.parentId && !base.has(id)) newReplies.add(comment.parentId);
    for (const [id, before] of base) {
      const comment = live.get(id);
      if (file.has(id) || held.has(id) || promoted.has(id) || !comment || comment.text !== before.text) continue;
      if (!comment.parentId) {
        if (!newReplies.has(id) && !comment.resolved && before.resolvedAt === undefined) {
          resolving.push({ kind: 'resolve', id, resolved: true, by: pusher.keepsSource ? 'user' : 'agent' });
        }
      } else if (file.has(comment.parentId) && comment.author === pusher.id) {
        removing.add(id);
      }
    }
  }
  const add = (item: PlannedComment) => {
    if ((item.kind === 'root' || item.kind === 'reply') && (live.has(item.id) || taken.has(item.id))) return;
    if (item.kind === 'root' && options.deferNew) return;
    if (item.kind === 'root' || item.kind === 'reply') taken.add(item.id);
    out.push(item);
  };
  /** The file's words for `id` kept as a new comment: a reply in the doc's thread `root`, or a new thread on `passage`. */
  const keep = (id: string, entry: SidecarEntry, root: string | null, passage: string) => {
    for (let n = 0; n < KEPT_TRIES; n += 1) {
      const keptId = kept(id, entry.text, n);
      const there = live.get(keptId);
      if (there?.text === entry.text) {
        // Already kept, from this push sent before: it stays, even where the file dropped it.
        removing.delete(keptId);
        return;
      }
      if (there || taken.has(keptId)) continue;
      if (root) add({ kind: 'reply', id: keptId, entry: own(entry), parentId: root });
      else add({ kind: 'root', id: keptId, entry: own(entry), passage });
      return;
    }
  };
  const sorted = [...file].sort(([a, x], [b, y]) => x.createdAt - y.createdAt || (a < b ? -1 : a > b ? 1 : 0));
  const newRoots = new Set<string>();
  const changedHere = (entry: SidecarEntry, before: SidecarEntry | undefined) => !before || entry.text !== before.text;
  const existing = (id: string, entry: SidecarEntry, before: SidecarEntry | undefined, comment: LiveComment) => {
    const root = liveRoot(id);
    if (entry.text !== comment.text && entry.text.trim() && changedHere(entry, before)) {
      if (before && comment.text === before.text && comment.author === pusher.id) add({ kind: 'edit', id, text: entry.text });
      else keep(id, entry, root, fileRoot(id));
    }
    if (!comment.parentId) {
      const mine = entry.resolvedAt !== undefined;
      const was = before ? before.resolvedAt !== undefined : comment.resolved;
      if (mine !== was && comment.resolved === was) add({ kind: 'resolve', id, resolved: mine, by: pusher.keepsSource ? (entry.resolvedBy ?? entry.source) : 'agent' });
    }
  };
  for (const [id, entry] of sorted) {
    if (fileRoot(id) !== id) continue;
    const comment = live.get(id);
    const before = base.get(id);
    if (comment) existing(id, entry, before, comment);
    else if (before) {
      // Deleted in the doc: the deletion stands; words the file changed go in again, on the same passage.
      if (entry.text !== before.text && entry.text.trim()) keep(id, entry, null, id);
    } else if (entry.text.trim() && !options.deferNew) {
      add({ kind: 'root', id, entry: own(entry), passage: id });
      newRoots.add(id);
    }
  }
  for (const [id, entry] of sorted) {
    const root = fileRoot(id);
    if (root === id) continue;
    const comment = live.get(id);
    const before = base.get(id);
    if (comment) {
      existing(id, entry, before, comment);
      continue;
    }
    if (!entry.text.trim() || (before && entry.text === before.text)) continue;
    const thread = liveRoot(root) ?? (newRoots.has(root) ? root : null);
    // A new reply joins its thread; one whose thread the doc no longer has, or an edited reply the doc deleted, is kept.
    if (!before && thread) add({ kind: 'reply', id, entry: own(entry), parentId: thread });
    else keep(id, entry, thread, root);
  }
  out.push(...resolving, ...[...removing].map((id): PlannedComment => ({ kind: 'remove', id })));
  return out;
}

/**
 * How many comments a file's comments.json adds, changes or drops against the agreed one: the comment rate a push
 * spends. A thread resolved or dropped is one, however many replies moss writes it on.
 */
export function changedComments(file: unknown, base: unknown): number {
  const before = new Map(coerceSidecar(base));
  const after = new Map(coerceSidecar(file));
  // What the server writes for a reader (a picture's part and name) is no change, kept, dropped or older.
  const shape = (entry: SidecarEntry | undefined) => {
    if (!entry) return 'null';
    const { area: _area, pictureLabel: _label, ...words } = entry;
    void _area;
    void _label;
    if (!words.parentId) return JSON.stringify(words);
    const { resolvedAt: _at, resolvedBy: _by, ...reply } = words;
    void _at;
    void _by;
    return JSON.stringify(reply);
  };
  let n = 0;
  for (const [id, entry] of after) if (shape(entry) !== shape(before.get(id))) n += 1;
  if (after.size) for (const [id, entry] of before) if (!after.has(id) && (!entry.parentId || after.has(entry.parentId))) n += 1;
  return n;
}
