// Moss's comment markers in a note's body (comments.md §13): moss saves each commented range between
// %%m:<ids>:start%% and %%m:<ids>:end%%, a block's on lines of their own, beside a comments.json sidecar. A push that
// carries comments sends the file's body with its markers; the server takes them out before it merges the text, and
// carries each range onto the text the push landed. Markers in the frontmatter are text, as moss's importer reads them.
import { splitFrontmatter } from '@moss-desktop/common/markdown-layers';
import { markerMatches } from '@moss-multi/protocol/title-line';
import { DIFF_DELETE, DIFF_EQUAL, makeDiff, xIndex } from '@sanity/diff-match-patch';

/** One comment's words in a clean text, [from, to), and whether moss marked it as a block. */
export interface MarkerRange {
  id: string;
  from: number;
  to: number;
  block: boolean;
}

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

/**
 * The text without its markers, and each id's ranges in it as moss reads them: an opening marker adds its ids to those
 * open, and any closing marker closes every open id (moss's `$processCommentMarkers`). A marker on a line of its own
 * takes that line's break with it, so a block's markers leave the text as the export has it.
 */
export function splitMarkers(text: string): { clean: string; ranges: MarkerRange[] } {
  const head = headOf(text);
  const tokens: { at: number; ids: string[]; open: boolean; block: boolean }[] = [];
  let clean = text.slice(0, head);
  let last = head;
  for (const match of markerMatches(text.slice(head))) {
    const index = match.index + head;
    if (index < last) continue;
    const named = tokenIds(match.token);
    let from = index;
    let to = index + match.token.length;
    if (!named) {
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
    tokens.push({ at: clean.length, ...named, block });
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

/** `ranges` on `from` carried onto `to` by a character diff; a range none of whose characters is left is dropped. */
export function remapRanges(ranges: readonly MarkerRange[], from: string, to: string): MarkerRange[] {
  if (from === to || ranges.length === 0) return [...ranges];
  const diffs = makeDiff(from, to);
  const kept = (start: number, end: number) => {
    let at = 0;
    for (const [op, part] of diffs) {
      if (op !== DIFF_DELETE && op !== DIFF_EQUAL) continue;
      if (op === DIFF_EQUAL && at < end && at + part.length > start) return true;
      at += part.length;
    }
    return false;
  };
  return ranges.flatMap((range) => {
    const start = xIndex(diffs, range.from);
    const end = xIndex(diffs, range.to);
    return end > start && kept(range.from, range.to) ? [{ ...range, from: start, to: end }] : [];
  });
}

const markerToken = (ids: readonly string[], open: boolean): string => '%%m:' + ids.join(',') + ':' + (open ? 'start' : 'end') + '%%';

/**
 * `clean` with markers for `ranges` in moss's own form: one run per stretch the same ids cover, opened and closed with
 * all of them, so moss reads every range back whole; a block's on lines of their own.
 */
export function renderMarkers(clean: string, ranges: readonly MarkerRange[]): string {
  const live = ranges.filter((range) => range.to > range.from);
  const cuts = [...new Set(live.flatMap((range) => [range.from, range.to]))].sort((a, b) => a - b);
  const order = [...new Set(live.map((range) => range.id))];
  const runs: { from: number; to: number; ids: string[]; block: boolean }[] = [];
  for (let i = 0; i + 1 < cuts.length; i += 1) {
    const from = cuts[i]!;
    const to = cuts[i + 1]!;
    const over = live.filter((range) => range.from <= from && range.to >= to);
    if (!over.length) continue;
    const ids = order.filter((id) => over.some((range) => range.id === id));
    const block = over.every((range) => range.block);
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
