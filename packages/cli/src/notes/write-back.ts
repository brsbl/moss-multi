// The passage write-back: the server went from S0 to S1, and only the passages that changed are written into the file,
// which converts to S0. The file's own bytes everywhere else stay as they are: its line breaks, its spacing, its title
// line and its comment markers, which move with their words. A write-back is checked before it is used: the file's
// passage must change by as many lines as the server's did, every comment that had words keeps words, and the whole
// file must convert back to S1 exactly.
import { DIFF_DELETE, DIFF_EQUAL, makeDiff, xIndex } from '@sanity/diff-match-patch';
import { parseMoss, remapMarkers } from '../moss-format.ts';
import { type Hunk, lineDiff, withTail } from './lines.ts';

/** The server's form of a file: what a note created from it would hold. */
export type Convert = (file: string, moss: boolean) => Promise<string>;

const MODERN = /%%m:[^%\n:]+(?::[^%\n:]+)*:(?:start|end)%%/g;
const LEGACY_OPEN = '{%c:';
const LEGACY_CLOSE = '{%/c%}';
const LEGACY = /\{%c:[^%\n}]*%\}|\{%\/c%\}/g;

/** The text without comment markers of either form. */
export const stripMarkers = (s: string): string => s.replace(MODERN, '').replace(LEGACY, '');
const hasLegacy = (s: string) => s.includes(LEGACY_OPEN) || s.includes(LEGACY_CLOSE);

/** A frontmatter line whose plain value holds " #", which the server cannot write back exactly. */
function hashInFrontmatter(lines: string[]): boolean {
  return lines.some((line) => {
    const m = /^[\w-]+:[ \t]+(\S.*)$/.exec(line);
    if (!m) return false;
    const value = m[1]!;
    return !"'\"|>".includes(value[0]!) && /\s#/.test(value);
  });
}

const leading = (L: string[]) => {
  let k = 0;
  while (k < L.length && L[k] === '') k++;
  return k;
};
const trailing = (L: string[]) => {
  let k = 0;
  while (k < L.length && L[L.length - 1 - k] === '') k++;
  return k;
};
const size = (h: Hunk[]) => h.reduce((s, x) => s + (x.a1 - x.a0) + (x.b1 - x.b0), 0);

/** Each commented span's words, by comment id. */
function spans(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const open = new Map<string, number>();
  for (const m of text.matchAll(MODERN)) {
    const token = m[0];
    const id = token.slice(4, token.lastIndexOf(':'));
    if (token.endsWith(':start%%')) open.set(id, m.index + token.length);
    else if (open.has(id)) {
      out.set(id, stripMarkers(text.slice(open.get(id)!, m.index)).trim());
      open.delete(id);
    }
  }
  return out;
}

/** Faults a test plants in the write-back, to see that the checks catch them. */
export type WriteBackFault = '' | 'cut-neighbours' | 'extra-line';

export type WriteBack = { ok: true; file: string } | { ok: false; reason: string; retry?: boolean };

/**
 * The file F (which converts to S0) with the server's changes from S0 to S1 written in, passage by passage. A planted
 * fault skips the checks, as a faulty write-back would.
 */
export async function writeBack(Fwhole: string, S0: string, S1: string, moss: boolean, convert: Convert, fault: WriteBackFault = ''): Promise<WriteBack> {
  // Only the newlines after the last block changed (an empty paragraph the app keeps there): nothing for the file.
  if (withTail(S0, S1) === S1) return { ok: true, file: Fwhole };
  const first = await attempt(Fwhole, S0, S1, moss, convert, fault, false);
  if (first.ok || !first.retry) return first;
  // A passage the file lays out its own way (two bold words where the server holds one bold span, say) cannot always
  // take the server's character edits: the markup splits. Such a passage, when it holds no comment markers, is
  // written as the server has it, and the whole is checked again.
  const second = await attempt(Fwhole, S0, S1, moss, convert, fault, true);
  return second.ok ? second : first;
}

async function attempt(Fwhole: string, S0: string, S1: string, moss: boolean, convert: Convert, fault: WriteBackFault, plain: boolean): Promise<WriteBack & { retry?: boolean }> {
  const checked = fault === '';
  let laidOut = false;
  // The title line (and the blank lines after it) is not in the server text: set it aside and put it back after.
  const W = Fwhole.split('\n');
  let span: string[] = [];
  let spanAt = -1;
  if (moss) {
    const title = parseMoss(Fwhole).title;
    let i = W[0] === '---' ? W.indexOf('---', 1) + 1 : 0;
    while (i < W.length && W[i]!.trim() === '') i++;
    if (title !== undefined && W[i] !== undefined && /^#\s/.test(W[i]!)) {
      let j = i + 1;
      while (j < W.length && W[j]!.trim() === '') j++;
      span = W.slice(i, j);
      spanAt = i;
      W.splice(i, j - i);
    }
  }
  const Fl = W;
  const A = S0.split('\n');
  const B = S1.split('\n');
  const s2f = new Int32Array(A.length).fill(-1);
  lineDiff(Fl.map(stripMarkers), A).a2b.forEach((s, f) => {
    if (s >= 0) s2f[s] = f;
  });
  const { a2b, hunks } = lineDiff(A, B);
  const anchored = (i: number) => s2f[i]! >= 0 && a2b[i]! >= 0;
  const regions: { a0: number; a1: number }[] = [];
  for (const h of hunks) {
    let p = h.a0 - 1;
    while (p >= 0 && !anchored(p)) p--;
    let q = h.a1;
    while (q < A.length && !anchored(q)) q++;
    const last = regions[regions.length - 1];
    if (last && p + 1 <= last.a1) last.a1 = Math.max(last.a1, q);
    else regions.push({ a0: p + 1, a1: q });
  }
  const fmEnd = Fl[0] === '---' ? Fl.indexOf('---', 1) : -1;
  const out = [...Fl];
  const touched: [number, number][] = [];
  const moved: [number, number, number][] = [];
  const item = /^\s*(?:[-*+]|\d+[.)])\s/;
  for (const r of [...regions].reverse()) {
    let f0 = r.a0 === 0 ? 0 : s2f[r.a0 - 1]! + 1;
    // At the end, keep any extra blank lines the file has after its last line.
    let f1 = r.a1 >= A.length ? Fl.length - Math.max(0, trailing(Fl) - trailing(A)) : s2f[r.a1]!;
    const b0 = r.a0 === 0 ? 0 : a2b[r.a0 - 1]! + 1;
    const b1 = r.a1 >= A.length ? B.length : a2b[r.a1]!;
    // Blank lines the file has at the edges of the passage and the server does not stay where they are.
    const sA = A.slice(r.a0, r.a1);
    // A list item added where the server joined two lists belongs right after the item before it.
    if (!sA.length && Fl.slice(f0, f1).every((l) => l === '') && f0 > 0 && item.test(Fl[f0 - 1]!) && item.test(B[b0] ?? '')) f1 = f0;
    const x = leading(Fl.slice(f0, f1)) - leading(sA);
    if (x > 0) f0 += x;
    const y = trailing(Fl.slice(f0, f1)) - trailing(sA);
    if (y > 0 && f1 - y >= f0) f1 -= y;
    const oldF = Fl.slice(f0, f1);
    const oldS = A.slice(r.a0, r.a1);
    const newS = B.slice(b0, b1);
    const Fr = oldF.join('\n');
    const Or = oldS.join('\n');
    const Nr = newS.join('\n');
    if (hasLegacy(Fr)) return { ok: false, reason: 'old-style comment markers in the passage' };
    if (fmEnd > 0 && f0 <= fmEnd && hashInFrontmatter(Fl.slice(1, fmEnd))) return { ok: false, reason: 'a property holds " #", which cannot be written back exactly' };
    const markers: { at: number; token: string }[] = [];
    let clean = '';
    let last = 0;
    for (const m of Fr.matchAll(MODERN)) {
      clean += Fr.slice(last, m.index);
      markers.push({ at: clean.length, token: m[0] });
      last = m.index + m[0].length;
    }
    clean += Fr.slice(last);
    let replaced: string;
    if (clean === Or) {
      // The passage is the server's, markers aside: write the new passage and carry the markers onto it.
      const kept = remapMarkers(markers, Or, Nr);
      // A pair whose words are gone is dropped, as moss drops it; its record stays in comments.json.
      let t = '';
      let at = 0;
      for (const m of [...kept].sort((p, q) => p.at - q.at)) {
        t += Nr.slice(at, m.at) + m.token;
        at = m.at;
      }
      replaced = t + Nr.slice(at);
    } else if (plain && markers.length === 0) {
      replaced = Nr;
    } else {
      // The file lays the passage out its own way: carry the server's character edits onto the file's passage.
      laidOut = true;
      const toFile = makeDiff(Or, Fr);
      const edits = makeDiff(Or, Nr);
      const splices: { from: number; to: number; text: string }[] = [];
      let pos = 0;
      for (const [op, text] of edits) {
        if (op === DIFF_EQUAL) {
          pos += text.length;
          continue;
        }
        if (op === DIFF_DELETE) {
          splices.push({ from: xIndex(toFile, pos), to: xIndex(toFile, pos + text.length), text: '' });
          pos += text.length;
        } else splices.push({ from: xIndex(toFile, pos), to: xIndex(toFile, pos), text });
      }
      let t = Fr;
      for (const s of splices.reverse()) t = t.slice(0, s.from) + s.text + t.slice(s.to);
      replaced = t;
    }
    const rep = replaced === '' ? (newS.length === 0 ? [] : ['']) : replaced.split('\n');
    // The file's passage must change by as many lines as the server's did.
    if (checked && size(lineDiff(oldF.map(stripMarkers), rep.map(stripMarkers)).hunks) !== size(lineDiff(oldS, newS).hunks)) {
      return { ok: false, reason: 'the passage is laid out differently in the file', retry: laidOut };
    }
    out.splice(f0, f1 - f0, ...rep);
    touched.push([f0, f0 + rep.length]);
    moved.push([f0, f1, rep.length]);
  }
  if (fault === 'cut-neighbours') {
    for (const [a, b] of touched) for (const j of [a - 1, b]) if (out[j] && /\b[A-Za-z]{4,}\b/.test(out[j]!)) out[j] = out[j]!.replace(/\b[A-Za-z]{4,}\b\s?/, '');
  }
  if (fault === 'extra-line') for (const [, b] of touched) out.splice(b, 0, '');
  if (spanAt >= 0) {
    let at = spanAt;
    for (const [a, b, n] of moved) {
      if (b <= spanAt && !(a === spanAt && b === spanAt)) at += n - (b - a);
      else if (a < spanAt && b > spanAt) return { ok: false, reason: 'an edit reaches across the title line' };
    }
    out.splice(Math.min(at, out.length), 0, ...span);
  }
  // Keep the file's own ending.
  if (!moved.some(([, b]) => b >= Fl.length)) {
    const want = trailing(Fwhole.split('\n'));
    while (trailing(out) > want && out.length > 1) out.pop();
    while (trailing(out) < want) out.push('');
  }
  const file = out.join('\n');
  if (checked) {
    // Every comment that had words keeps words.
    const before = spans(Fwhole);
    const after = spans(file);
    for (const [id, words] of before) if (words && after.has(id) && !after.get(id)) return { ok: false, reason: 'a comment would lose its words' };
    // A converter that cannot be reached is a passing failure: it is thrown, and the step runs again later.
    const back = await convert(file, moss);
    if (withTail(back, S1) !== S1) return { ok: false, reason: 'the passage would not come back the same', retry: laidOut };
  }
  return { ok: true, file };
}
