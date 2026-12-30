// The moss interchange format for files sync tracks in moss mode (A§12): moss saves a note as its frontmatter, a
// leading `# Title` line, then the body with `%%m:<ids>:start%%` / `%%m:<ids>:end%%` markers around each commented
// range, beside a comments.json sidecar. The server holds the clean body; these map one form onto the other. Markers
// move with the text through a character diff, so a comment's markers stay on its words when either side edits.
import { markerMatches, matchTitleLine } from '@moss-multi/protocol/title-line';
import { DIFF_DELETE, DIFF_EQUAL, makeDiff, xIndex } from '@sanity/diff-match-patch';

const BLANK_LINES = /^(?:[^\S\r\n]*\r?\n)*/;

export interface Marker {
  /** Where the marker sits in the clean text. */
  at: number;
  /** The marker as the file has it, with its line break when it is on a line of its own (around a block). */
  token: string;
}

export interface MossNote {
  /** The leading `# Title` line's text, if the note has one. */
  title: string | undefined;
  /** What the server holds: the frontmatter and body, with no title line and no markers. */
  clean: string;
  markers: Marker[];
}

/** The frontmatter block at the start of `text` (`---` to `---`), or ''. */
export function frontmatterOf(text: string): string {
  const match = /^---\r?\n(?:[\s\S]*?\r?\n)?---[^\S\r\n]*(?:\r?\n|$)/.exec(text);
  return match ? match[0] : '';
}

/** Whether `text` carries moss comment markers. */
export const hasMarkers = (text: string): boolean => !markerMatches(text).next().done;

/** The note's title, its clean text, and its markers; a block's marker lines leave the clean text as the export has it. */
export function parseMoss(text: string): MossNote {
  const head = frontmatterOf(text);
  const body = text.slice(head.length);
  const lead = BLANK_LINES.exec(body)![0].length;
  const title = matchTitleLine(body.slice(lead))?.line.trim() || undefined;
  const parsed = markerTokens(text);
  return { title, clean: parsed.clean, markers: parsed.tokens.map((token) => ({ at: token.at, token: text.slice(token.start, token.end) })) };
}

/**
 * Carries `markers` from `from` onto `to`. A pair whose text was deleted entirely is dropped, as moss drops a
 * comment's markers when its words go; the record stays in comments.json.
 */
export function remapMarkers(markers: Marker[], from: string, to: string): Marker[] {
  if (markers.length === 0) return [];
  if (from === to) return markers;
  const diffs = makeDiff(from, to);
  // Pair each start with its end; a pair none of whose characters survive is dropped.
  const dropped = new Set<number>();
  const open = new Map<string, number[]>();
  markers.forEach((marker, i) => {
    const token = marker.token.trim();
    const ids = token.replace(/:(?:start|end)%%$/, '');
    if (token.endsWith(':start%%')) {
      open.set(ids, [...(open.get(ids) ?? []), i]);
      return;
    }
    const start = open.get(ids)?.pop();
    if (start === undefined) return;
    const first = markers[start]!.at;
    if (first < marker.at && !survives(diffs, first, marker.at)) dropped.add(start).add(i);
  });
  return markers.flatMap((marker, i) => (dropped.has(i) ? [] : [{ ...marker, at: xIndex(diffs, marker.at) }]));
}

/** Whether any character of `from`'s [start, end) is still in the new text. */
function survives(diffs: ReturnType<typeof makeDiff>, start: number, end: number): boolean {
  let at = 0;
  for (const [op, text] of diffs) {
    if (op === DIFF_DELETE || op === DIFF_EQUAL) {
      if (op === DIFF_EQUAL && at < end && at + text.length > start) return true;
      at += text.length;
    }
  }
  return false;
}

/** The note as moss saves it: frontmatter, the `# Title` line, then the body with `markers` put back. */
export function renderMoss(clean: string, title: string, markers: Marker[]): string {
  let text = '';
  let last = 0;
  for (const marker of [...markers].sort((a, b) => a.at - b.at)) {
    text += clean.slice(last, marker.at) + marker.token;
    last = marker.at;
  }
  text += clean.slice(last);
  const head = frontmatterOf(text);
  const body = text.slice(head.length).replace(BLANK_LINES, '');
  return title.trim() ? `${head}# ${title.trim()}\n\n${body}` : head + body;
}

/** One marker in a note file: where it sits in the file and in the clean text, its ids, and whether it opens. */
export interface MarkerToken {
  /** Its place in the file, with the line break of a marker on a line of its own. */
  start: number;
  end: number;
  /** Its place in the clean text. */
  at: number;
  ids: string[];
  open: boolean;
  /** On a line of its own, as moss writes the markers around a block. */
  block: boolean;
}

const TOKEN = /^%%m:\s*([A-Za-z0-9_,\-\s]+?)\s*:(start|end)%%$/;

/** The ids and side of a marker token, or null for one that names none. */
export function tokenIds(token: string): { ids: string[]; open: boolean } | null {
  const match = TOKEN.exec(token);
  if (!match) return null;
  const ids = match[1]!.split(',').map((id) => id.trim()).filter(Boolean);
  return ids.length ? { ids, open: match[2] === 'start' } : null;
}

/** A marked text split into its parts: what comes before the body (frontmatter, and the title line when \`titled\`), and its markers. */
export interface MarkedText {
  /** What the server holds: the text with no title line and no markers, a block's marker lines included. */
  clean: string;
  tokens: MarkerToken[];
  /** The frontmatter's length, and the length of the title line and its blank lines after it. */
  head: number;
  skip: number;
}

/**
 * A note file's markers (or, with \`titled\` false, a body's, such as the server's marker export) with their places in
 * the file and in its clean text. A marker on a line of its own takes that line's break with it, so a block's markers
 * leave the clean text as the export has it.
 */
export function markerTokens(text: string, titled = true): MarkedText {
  const head = frontmatterOf(text);
  let body = text.slice(head.length);
  let skip = 0;
  const lead = BLANK_LINES.exec(body)![0].length;
  const line = titled ? matchTitleLine(body.slice(lead)) : null;
  if (line && line.line.trim()) {
    const after = body.slice(lead + line.length);
    skip = lead + line.length + BLANK_LINES.exec(after)![0].length;
    body = body.slice(skip);
  }
  const withMarkers = head + body;
  const toFile = (index: number) => (index < head.length ? index : index + skip);
  const tokens: MarkerToken[] = [];
  let clean = '';
  let last = 0;
  for (const match of markerMatches(withMarkers)) {
    if (match.index < last) continue;
    const named = tokenIds(match.token);
    let from = match.index;
    let to = match.index + match.token.length;
    if (!named) {
      clean += withMarkers.slice(last, to);
      last = to;
      continue;
    }
    const lineStart = from === head.length || withMarkers[from - 1] === '\n';
    const lineEnd = to === withMarkers.length || withMarkers[to] === '\n';
    const block = lineStart && lineEnd && (named.open ? withMarkers[to] === '\n' : from > last && withMarkers[from - 1] === '\n');
    if (block && named.open) to += 1;
    if (block && !named.open) from -= 1;
    clean += withMarkers.slice(last, from);
    tokens.push({ start: toFile(from), end: toFile(to), at: clean.length, ...named, block });
    last = to;
  }
  clean += withMarkers.slice(last);
  return { clean, tokens, head: head.length, skip };
}

/** A comment's words in the clean text, [from, to), and whether it is on a block, as moss marks one. */
export interface MarkerRange {
  id: string;
  from: number;
  to: number;
  block: boolean;
}

/**
 * Each id's ranges as moss reads its markers: an opening marker adds its ids to those open, and any closing marker
 * closes every open id (moss's \`$processCommentMarkers\`).
 */
export function markerRanges(tokens: MarkerToken[]): MarkerRange[] {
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
  return ranges;
}

/** A marker token naming \`ids\`. */
export const markerToken = (ids: readonly string[], open: boolean): string => '%%m:' + ids.join(',') + ':' + (open ? 'start' : 'end') + '%%';

/**
 * The clean body \`clean\` with markers for \`ranges\` in moss's own form: one run per stretch of text the same ids
 * cover, each opened and closed with all of them, so moss reads every range back whole; a block's on lines of its own.
 */
export function renderMarkers(clean: string, ranges: MarkerRange[]): string {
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

/**
 * The note file with \`add\` marked and the ids in \`remove\` unmarked, every marker written again in moss's form.
 * Nothing but markers changes: the frontmatter, title line, blank lines and words stay byte for byte.
 */
export function editMarkers(text: string, add: MarkerRange[], remove: ReadonlySet<string> = new Set()): string {
  const parsed = markerTokens(text);
  if (!add.length && !parsed.tokens.some((token) => token.ids.some((id) => remove.has(id)))) return text;
  const kept = markerRanges(parsed.tokens).filter((range) => !remove.has(range.id));
  const ranges = [...kept, ...add].filter((range) => range.from >= parsed.head);
  const body = renderMarkers(parsed.clean.slice(parsed.head), ranges.map((range) => ({ ...range, from: range.from - parsed.head, to: range.to - parsed.head })));
  return text.slice(0, parsed.head + parsed.skip) + body;
}
