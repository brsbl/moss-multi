// Moss's comment markers in a note's body (comments.md §13): moss saves each commented range between
// %%m:<ids>:start%% and %%m:<ids>:end%%, a block's on lines of their own, beside a comments.json sidecar. A push that
// carries comments sends the file's body with its markers; the server takes out only the markers of comments the file
// names, outside code and the frontmatter, and carries each range onto the text the push landed. Any other marker-shaped
// text is the note's own text and stays.
import { splitFrontmatter } from '@moss-desktop/common/markdown-layers';
import { mapOutsideFencedCodeBlocksOnly } from '@moss-desktop/renderer/editor/markdown/normalize';
import { MAX_QUOTE } from '@moss-multi/core/anchor-frame';
import { diffText, SERVER_CELL_BUDGET } from '@moss-multi/core/text-diff';
import { markerMatches } from '@moss-multi/protocol/title-line';

/** One comment's words in a clean text, [from, to), and whether moss marked it as a block. */
export interface MarkerRange {
  id: string;
  from: number;
  to: number;
  block: boolean;
}

/** The work one remap may spend: a long rewrite is aligned more coarsely, never slowly; what it cannot align detaches. */
const REMAP_BUDGET = 16 * SERVER_CELL_BUDGET;

const TOKEN = /^%%m:([A-Za-z0-9_,\-\s]+):(start|end)%%$/;

function tokenIds(token: string): { ids: string[]; open: boolean } | null {
  const match = TOKEN.exec(token);
  if (!match) return null;
  const ids = match[1]!.split(',').map((id) => id.trim()).filter(Boolean);
  return ids.length ? { ids, open: match[2] === 'start' } : null;
}

/** The length of the frontmatter block `text` starts with, when it parses; markers before that are left alone. */
function headOf(text: string): number {
  const parts = splitFrontmatter(text);
  return parts.hasFrontmatter && !parts.error ? text.length - parts.body.length : 0;
}

/** Where code spans are in a stretch outside fences: backtick runs closed by a run of the same length, as moss reads them. */
function codeSpans(segment: string): [number, number][] {
  const spans: [number, number][] = [];
  let i = 0;
  while (i < segment.length) {
    if (segment[i] !== '`') {
      i += 1;
      continue;
    }
    let slashes = 0;
    for (let at = i - 1; at >= 0 && segment[at] === '\\'; at -= 1) slashes += 1;
    if (slashes % 2 === 1) {
      i += 1;
      continue;
    }
    let ticks = 1;
    while (segment[i + ticks] === '`') ticks += 1;
    const close = segment.indexOf('`'.repeat(ticks), i + ticks);
    if (close < 0) {
      i += ticks;
      continue;
    }
    spans.push([i, close + ticks]);
    i = close + ticks;
  }
  return spans;
}

/** For each character of `text`, whether it is outside fenced code and code spans: moss's own fence scan, then its spans. */
function outsideCode(text: string): (at: number) => boolean {
  const OUT = '\u0001';
  const masked = mapOutsideFencedCodeBlocksOnly(text, (segment) => {
    const chars = OUT.repeat(segment.length).split('');
    for (const [from, to] of codeSpans(segment)) for (let at = from; at < to; at += 1) chars[at] = '\u0002';
    return chars.join('');
  });
  // A marker starts with '%', which a fence keeps as it is, so a fenced marker never reads as outside.
  return (at) => masked[at] === OUT;
}

/**
 * The text without the markers of the comments `known` names, and each such id's ranges in it as moss reads them: an
 * opening marker adds its ids to those open, and any closing marker closes every open id (moss's
 * `$processCommentMarkers`). A marker on a line of its own takes that line's break with it, so a block's markers leave
 * the text as the export has it. A marker in code or the frontmatter, or naming no comment the file has, is text.
 */
export function splitMarkers(text: string, known: (id: string) => boolean): { clean: string; ranges: MarkerRange[] } {
  const head = headOf(text);
  const outside = outsideCode(text);
  const tokens: { at: number; ids: string[]; open: boolean; block: boolean }[] = [];
  let clean = text.slice(0, head);
  let last = head;
  for (const match of markerMatches(text.slice(head))) {
    const index = match.index + head;
    if (index < last) continue;
    const named = tokenIds(match.token);
    const ids = named && outside(index) ? named.ids.filter(known) : [];
    let from = index;
    let to = index + match.token.length;
    if (!named || !ids.length) {
      clean += text.slice(last, to);
      last = to;
      continue;
    }
    const lineStart = from === head || text[from - 1] === '\n';
    const lineEnd = to === text.length || text[to] === '\n';
    const block = lineStart && lineEnd && (named.open ? text[to] === '\n' : from > last && text[from - 1] === '\n');
    if (block && named.open) to += 1;
    if (block && !named.open) from -= 1;
    clean += text.slice(last, from);
    tokens.push({ at: clean.length, ids, open: named.open, block });
    last = to;
  }
  clean += text.slice(last);
  const ranges: MarkerRange[] = [];
  let open: { id: string; from: number; block: boolean }[] = [];
  for (const token of tokens) {
    if (token.open) {
      for (const id of token.ids) if (!open.some((o) => o.id === id)) open.push({ id, from: token.at, block: token.block });
      continue;
    }
    for (const o of open) if (token.at > o.from) ranges.push({ id: o.id, from: o.from, to: token.at, block: o.block && token.block });
    open = [];
  }
  return { clean, ranges };
}

/**
 * `ranges` on `from` carried onto `to` by core's bounded diff. A range stays only where `to` has the very same words
 * (or the same picture) it had; one whose words changed, or that the diff could not align, is dropped and detaches.
 */
export function remapRanges(ranges: readonly MarkerRange[], from: string, to: string): MarkerRange[] {
  if (from === to || ranges.length === 0) return [...ranges];
  const ops = diffText(from, to, REMAP_BUDGET, true);
  // A start lands after text inserted at it, an end before, so words typed beside a range stay out of it.
  const starts = mapOffsets(ranges.map((range) => range.from), ops, false);
  const ends = mapOffsets(ranges.map((range) => range.to), ops, true);
  return ranges.flatMap((range) => {
    const start = starts.get(range.from)!;
    const end = ends.get(range.to)!;
    return end > start && to.slice(start, end) === from.slice(range.from, range.to) ? [{ ...range, from: start, to: end }] : [];
  });
}

/** Each offset of the old text at its place in the new, after (`before` false) or before what was inserted there. */
function mapOffsets(values: readonly number[], ops: ReturnType<typeof diffText>, before: boolean): Map<number, number> {
  const offsets = [...new Set(values)].sort((x, y) => x - y);
  const out = new Map<number, number>();
  let a = 0;
  let b = 0;
  let next = 0;
  const reached = (x: number, end: number) => (before ? x <= end : x < end);
  for (const op of ops) {
    if ('insert' in op) {
      b += op.insert.length;
      continue;
    }
    const n = 'retain' in op ? op.retain : op.delete;
    for (; next < offsets.length && reached(offsets[next]!, a + n); next += 1) out.set(offsets[next]!, 'retain' in op ? b + offsets[next]! - a : b);
    a += n;
    if ('retain' in op) b += n;
  }
  for (; next < offsets.length; next += 1) out.set(offsets[next]!, b + offsets[next]! - a);
  return out;
}

const markerToken = (ids: readonly string[], open: boolean): string => '%%m:' + ids.join(',') + ':' + (open ? 'start' : 'end') + '%%';

/**
 * `clean` with markers for `ranges` in moss's own form: one run per stretch the same ids cover, opened and closed with
 * all of them, so moss reads every range back whole; a block's on lines of their own. One sweep over the ends.
 */
export function renderMarkers(clean: string, ranges: readonly MarkerRange[]): string {
  const live = ranges.filter((range) => range.to > range.from);
  const order = new Map<string, number>();
  for (const range of live) if (!order.has(range.id)) order.set(range.id, order.size);
  const starts = new Map<number, MarkerRange[]>();
  const ends = new Map<number, MarkerRange[]>();
  for (const range of live) {
    starts.set(range.from, [...(starts.get(range.from) ?? []), range]);
    ends.set(range.to, [...(ends.get(range.to) ?? []), range]);
  }
  const cuts = [...new Set([...starts.keys(), ...ends.keys()])].sort((x, y) => x - y);
  const active = new Set<MarkerRange>();
  const runs: { from: number; to: number; ids: string[]; block: boolean }[] = [];
  for (let i = 0; i + 1 < cuts.length; i += 1) {
    const from = cuts[i]!;
    for (const range of ends.get(from) ?? []) active.delete(range);
    for (const range of starts.get(from) ?? []) active.add(range);
    if (!active.size) continue;
    const ids = [...new Set([...active].map((range) => range.id))].sort((x, y) => order.get(x)! - order.get(y)!);
    const block = [...active].every((range) => range.block);
    const to = cuts[i + 1]!;
    const before = runs[runs.length - 1];
    if (before && before.to === from && before.ids.join(',') === ids.join(',') && before.block === block) before.to = to;
    else runs.push({ from, to, ids, block });
  }
  let out = '';
  let last = 0;
  for (const run of runs) {
    out += clean.slice(last, run.from) + markerToken(run.ids, true) + (run.block ? '\n' : '');
    out += clean.slice(run.from, run.to) + (run.block ? '\n' : '') + markerToken(run.ids, false);
    last = run.to;
  }
  return out + clean.slice(last);
}

/**
 * The note's marked text with the held comments' markers added: their ranges on the pushed clean text carried onto the
 * note's export (as a push's new threads are), rendered together with the note's own. A held id the note also holds
 * takes the file's markers, as it takes the file's entry. gone: the held ids whose words the note no longer has, with
 * the words they had. Null when nothing is held on words, or the note's marked text does not read back to its export.
 */
export function heldMarkers(moss: { text: string; base: string; comments: Record<string, unknown> }, pushed: { clean: string; ranges: readonly MarkerRange[] },
  held: ReadonlyMap<string, unknown>): { text: string; gone: string[]; quotes: Map<string, string> } | null {
  const ranges = pushed.ranges.filter((range) => held.has(range.id));
  if (!ranges.length) return null;
  const own = splitMarkers(moss.text, (id) => Object.hasOwn(moss.comments, id));
  if (own.clean !== moss.base) return null;
  const moved = remapRanges(ranges, pushed.clean, moss.base);
  const kept = new Set(moved.map((range) => range.id));
  const quotes = new Map<string, string>();
  for (const range of ranges) {
    if (kept.has(range.id) || quotes.has(range.id)) continue;
    const quote = pushed.clean.slice(range.from, range.to).replace(/\s+/g, ' ').trim().slice(0, MAX_QUOTE);
    if (quote) quotes.set(range.id, quote);
  }
  const gone = [...new Set(ranges.map((range) => range.id))].filter((id) => !kept.has(id));
  const all = [...own.ranges.filter((range) => !held.has(range.id)), ...moved].sort((a, b) => a.from - b.from || b.to - a.to);
  return { text: renderMarkers(moss.base, all), gone, quotes };
}
