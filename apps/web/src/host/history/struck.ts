// The note just before a deletion, as markdown for Moss's own read-only editor (A§14): the removed passages struck
// through where they were, line by line inside each line's own markdown (a list item's marker, a heading's hashes, a
// table row's cells), so the view is the note as it looked, not its markdown. Code cannot be struck through: a removed
// line of code shows as it was.
import { isTableDivider, linePrefix } from './restore-passage.ts';

/** Where a passage was in the note as it was. */
export interface StruckPassage {
  markdown: string;
  start: number;
  end: number;
}

const FENCE = /^\s*(```|~~~)/;
const TABLE_LINE = /^\s*\|/;

/** Words struck through, the spaces around them left outside the marks. */
function strike(text: string): string {
  const words = text.trim();
  if (!words) return text;
  return text.slice(0, text.length - text.trimStart().length) + '~~' + words + '~~' + text.slice(text.trimEnd().length);
}

/** One whole line struck through inside its own markdown. */
export function strikeLine(line: string): string {
  if (!line.trim() || FENCE.test(line)) return line;
  if (TABLE_LINE.test(line)) {
    if (isTableDivider(line)) return line;
    const cells = line.split('|');
    return cells.map((cell, index) => (index === 0 || index === cells.length - 1 ? cell : strike(cell))).join('|');
  }
  const prefix = linePrefix(line);
  return line.slice(0, prefix) + strike(line.slice(prefix));
}

/** before with passages struck through; passages that overlap one already struck are skipped. */
export function struckMarkdown(before: string, passages: StruckPassage[]): string {
  const sorted = [...passages].filter((p) => p.end > p.start && before.slice(p.start, p.end) === p.markdown).sort((a, b) => a.start - b.start);
  let out = '';
  let at = 0;
  let fenced = false;
  let next = 0;
  // Line by line, so a passage's lines are struck inside their own markdown and never inside code.
  while (at < before.length) {
    const nl = before.indexOf('\n', at);
    const end = nl === -1 ? before.length : nl;
    const line = before.slice(at, end);
    const fence = FENCE.test(line);
    while (next < sorted.length && sorted[next]!.end <= at) next += 1;
    const over = sorted.slice(next).filter((p) => p.start < end && p.end > at);
    if (!over.length || fenced || fence) out += line;
    else {
      let piece = '';
      let from = 0;
      for (const p of over) {
        const s = Math.max(p.start, at) - at;
        const e = Math.min(p.end, end) - at;
        if (s < from) continue;
        piece += line.slice(from, s);
        piece += s === 0 && e === line.length ? strikeLine(line) : strike(line.slice(s, e));
        from = e;
      }
      out += piece + line.slice(from);
    }
    if (fence) fenced = !fenced;
    if (nl === -1) break;
    out += '\n';
    at = nl + 1;
  }
  return out;
}

/** The passages alone, struck through, when the note as it was is no longer kept. */
export const struckPassages = (passages: { markdown: string }[]): string =>
  passages.map((p) => p.markdown.split('\n').map(strikeLine).join('\n')).join('\n\n');

/** Inline marks off: a picture's alt text, a link's words, no emphasis or code marks. One pass, no backtracking. */
function unmarked(text: string): string {
  let out = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    const picture = char === '!' && text[index + 1] === '[';
    if (char === '[' || picture) {
      const open = picture ? index + 1 : index;
      const close = text.indexOf(']', open + 1);
      if (close !== -1 && text[close + 1] === '(') {
        const end = text.indexOf(')', close + 2);
        if (end !== -1) {
          const words = text.slice(open + 1, close);
          out += picture ? words || 'image' : unmarked(words);
          index = end;
          continue;
        }
      }
    }
    if (char !== '*' && char !== '_' && char !== '~' && char !== '`') out += char;
  }
  return out;
}

/** A passage as plain words, for a list or a label: a table row's cells ("Pears, 5"), code as its text, no Markdown marks. */
export function plainText(markdown: string): string {
  const out: string[] = [];
  let fenced = false;
  // A list or a label shows the start only.
  for (const line of markdown.slice(0, 2000).split('\n')) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) out.push(line.trim());
    else if (/^\s*(?::::|===\s)/.test(line)) continue;
    else if (TABLE_LINE.test(line)) {
      if (!isTableDivider(line)) out.push(line.split('|').map((cell) => unmarked(cell).trim()).filter(Boolean).join(', '));
    } else out.push(unmarked(line.slice(linePrefix(line))));
  }
  return out.filter((words) => words.trim()).join(' ').replace(/\s+/g, ' ').trim();
}
