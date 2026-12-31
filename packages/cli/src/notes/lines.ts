// The notes sync's line algebra: a line diff, the three-way merge that keeps decided groups for her, and the passages
// a file keeps its own way while the server goes on. Everything here is pure: texts in, texts out.
import { DIFF_DELETE, DIFF_EQUAL, makeDiff } from '@sanity/diff-match-patch';

export interface Hunk {
  a0: number;
  a1: number;
  b0: number;
  b1: number;
}

/** More distinct lines than the line diff has codes for: the note stops rather than be diffed wrong. */
export class TooManyLines extends Error {
  constructor() {
    super('the note has more distinct lines than the sync can compare (' + MAX_DISTINCT + ')');
  }
}

/** One code per distinct line, surrogates aside: 1 to 0xd7ff and 0xe000 to 0xffff. */
export const MAX_DISTINCT = 0xd7ff + 0x2000;

/** Lines of a against lines of b: each line of a mapped to its line in b (-1 where changed), and the hunks. */
export function lineDiff(a: string[], b: string[]): { a2b: Int32Array; hunks: Hunk[] } {
  const ids = new Map<string, string>();
  let code = 1;
  const enc = (lines: string[]) => lines.map((line) => {
    let c = ids.get(line);
    if (c === undefined) {
      if (code === 0xd800) code = 0xe000;
      if (code > 0xffff) throw new TooManyLines();
      c = String.fromCharCode(code++);
      ids.set(line, c);
    }
    return c;
  }).join('');
  const ops = makeDiff(enc(a), enc(b));
  const a2b = new Int32Array(a.length).fill(-1);
  const hunks: Hunk[] = [];
  let ai = 0;
  let bi = 0;
  let cur: Hunk | null = null;
  for (const [op, text] of ops) {
    if (op === DIFF_EQUAL) {
      if (cur) hunks.push(cur);
      cur = null;
      for (let k = 0; k < text.length; k++) a2b[ai + k] = bi + k;
      ai += text.length;
      bi += text.length;
      continue;
    }
    cur ??= { a0: ai, a1: ai, b0: bi, b1: bi };
    if (op === DIFF_DELETE) {
      ai += text.length;
      cur.a1 = ai;
    } else {
      bi += text.length;
      cur.b1 = bi;
    }
  }
  if (cur) hunks.push(cur);
  return { a2b, hunks };
}

/**
 * F with each change from A that touches a line `held` matches put back as A has it: the rest of the save goes on
 * while those lines wait.
 */
export function holdLines(A: string, F: string, held: (line: string) => boolean): string {
  const a = A.split('\n');
  const f = F.split('\n');
  const out = [...f];
  for (const h of lineDiff(a, f).hunks.reverse()) if (f.slice(h.b0, h.b1).some(held)) out.splice(h.b0, h.b1 - h.b0, ...a.slice(h.a0, h.a1));
  return out.join('\n');
}

/** How many lines differ between two texts. */
export const lineDistance = (a: string, b: string): number =>
  lineDiff(a.split('\n'), b.split('\n')).hunks.reduce((sum, h) => sum + (h.a1 - h.a0) + (h.b1 - h.b0), 0);

export const replaceAt = (text: string, at: number, len: number, lines: string[]): string => {
  const all = text.split('\n');
  all.splice(at, len, ...lines);
  return all.join('\n');
};

/** The newlines after a note's last block: empty paragraphs the app keeps there, which a file cannot hold. */
export const tailOf = (text: string): string => text.slice(bodyEnd(text));

/** text ending in the newlines `like` ends in, in place of its own. */
export const withTail = (text: string, like: string): string => text.slice(0, bodyEnd(text)) + tailOf(like);

function bodyEnd(text: string): number {
  let end = text.length;
  while (end > 0 && text[end - 1] === '\n') end--;
  return end;
}

export const touches = (a0: number, a1: number, b0: number, b1: number): boolean => a0 <= b1 && b0 <= a1;

/** Whether two ranges overlap; an empty range overlaps what holds it strictly inside, or starts where it is. */
function overlap(a0: number, a1: number, b0: number, b1: number): boolean {
  if (a0 === a1 && b0 === b1) return a0 === b0;
  if (a0 === a1) return (b0 < a0 && a0 < b1) || a0 === b0;
  if (b0 === b1) return (a0 < b0 && b0 < a1) || b0 === a0;
  return a0 < b1 && b0 < a1;
}

export type Kind = 'clash' | 'putback';

/** A range of the agreed text that she decides: the file's version there becomes a suggestion, or waits. */
export interface Forced {
  a0: number;
  a1: number;
  kind: Kind;
  /** Lines she added that the file dropped. */
  drop?: boolean;
}

/** Where the file's version differs in a decided range, at its place in the merged text: m, hers; t, the file's. */
export interface Group {
  at: number;
  len: number;
  m: string[];
  t: string[];
  kind: Kind;
}

/**
 * B: the text both sides last agreed on; S: the server's now; X: the file's now. Ordinary edits from either side go
 * through. Where both changed the same lines (a clash), or a forced range is touched, M keeps the server's version
 * and the file's version is a group.
 */
export function merge3(B: string, S: string, X: string, forced: Forced[] = []): { M: string; groups: Group[] } {
  const Bl = B.split('\n');
  const Sl = S.split('\n');
  const Xl = X.split('\n');
  const hS = lineDiff(Bl, Sl).hunks;
  let hX = lineDiff(Bl, Xl).hunks;
  // Lines she added that the file dropped: split a file change that also covers its neighbours, so the neighbours'
  // own edits go through and only her lines wait.
  for (const f of forced.filter((x) => x.drop && x.a1 > x.a0)) {
    hX = hX.flatMap((h) => {
      if (!(h.a0 < f.a1 && f.a0 < h.a1) || (h.a0 >= f.a0 && h.a1 <= f.a1)) return [h];
      const out: Hunk[] = [];
      const lo = Math.max(h.a0, f.a0);
      const hi = Math.min(h.a1, f.a1);
      const at = h.a0 < lo ? h.b1 : h.b0;
      if (h.a0 < lo) out.push({ a0: h.a0, a1: lo, b0: h.b0, b1: h.b1 });
      out.push({ a0: lo, a1: hi, b0: at, b1: at });
      if (hi < h.a1) out.push({ a0: hi, a1: h.a1, b0: at, b1: h.b1 });
      return out;
    });
  }
  interface G { a0: number; a1: number; s: Hunk[]; x: Hunk[]; kind: Kind | null }
  type Side = 's' | 'x' | 'f';
  const items: { a0: number; a1: number; side: Side; h: Hunk | null; kind: Kind | null }[] = [
    ...hS.map((h) => ({ a0: h.a0, a1: h.a1, side: 's' as Side, h, kind: null })),
    ...hX.map((h) => ({ a0: h.a0, a1: h.a1, side: 'x' as Side, h, kind: null })),
    ...forced.map((f) => ({ a0: f.a0, a1: f.a1, side: 'f' as Side, h: null, kind: f.kind })),
  ].sort((p, q) => p.a0 - q.a0 || p.a1 - q.a1);
  const groups: G[] = [];
  for (const it of items) {
    const g = groups[groups.length - 1];
    // The server's edits join anything on the same or a neighbouring line; a forced range joins only what overlaps it.
    let join = false;
    if (g) {
      if (it.side === 's' || g.s.length > 0) join = touches(g.a0, g.a1, it.a0, it.a1);
      else if (g.kind === null && it.side === 'x') join = touches(g.a0, g.a1, it.a0, it.a1) && it.a0 < g.a1;
      else join = overlap(g.a0, g.a1, it.a0, it.a1);
    }
    if (g && join) {
      g.a1 = Math.max(g.a1, it.a1);
      if (it.side === 's') g.s.push(it.h!);
      else if (it.side === 'x') g.x.push(it.h!);
      else g.kind = g.kind === 'clash' ? 'clash' : it.kind;
    } else {
      groups.push({ a0: it.a0, a1: it.a1, s: it.side === 's' ? [it.h!] : [], x: it.side === 'x' ? [it.h!] : [], kind: it.side === 'f' ? it.kind : null });
    }
  }
  const apply = (g: G, hs: Hunk[], L: string[]) => {
    const out: string[] = [];
    let p = g.a0;
    for (const h of [...hs].sort((a, b) => a.a0 - b.a0)) {
      out.push(...Bl.slice(p, h.a0), ...L.slice(h.b0, h.b1));
      p = Math.max(p, h.a1);
    }
    out.push(...Bl.slice(p, g.a1));
    return out;
  };
  const Mo: string[] = [];
  const out: Group[] = [];
  let p = 0;
  for (const g of groups) {
    Mo.push(...Bl.slice(p, g.a0));
    const m = apply(g, g.s, Sl);
    const t = apply(g, g.x, Xl);
    const kind: Kind | null = g.kind ?? (g.s.length && g.x.length ? 'clash' : null);
    if (!kind) Mo.push(...(g.s.length ? m : t));
    else {
      if (m.join('\n') !== t.join('\n')) out.push({ at: Mo.length, len: m.length, m, t, kind });
      Mo.push(...m);
    }
    p = g.a1;
  }
  Mo.push(...Bl.slice(p));
  return { M: Mo.join('\n'), groups: out };
}

/**
 * A passage where the file keeps its own version: lines [at, at+len) of the server text it was placed on are the
 * server's, and file the file's lines there. id: the suggestion that carries the file's version, if one could.
 * comment: its entry in the kept-both list in the app, if one was written.
 */
export interface Region {
  at: number;
  len: number;
  file: string[];
  id: string | null;
  why: string;
  comment?: string | null;
}

/** The regions placed on base, moved onto S; null when S changed one of them. */
export function locate(base: string, regions: Region[], S: string): Region[] | null {
  if (!regions.length) return [];
  const A = base.split('\n');
  const { a2b, hunks } = lineDiff(A, S.split('\n'));
  const out: Region[] = [];
  for (const r of regions) {
    if (r.len > 0) {
      if (hunks.some((h) => (h.a0 < r.at + r.len && r.at < h.a1) || (h.a0 === h.a1 && h.a0 > r.at && h.a0 < r.at + r.len))) return null;
      out.push({ ...r, at: a2b[r.at]! });
      continue;
    }
    if (hunks.some((h) => touches(h.a0, h.a1, r.at, r.at))) return null;
    out.push({ ...r, at: r.at === 0 ? 0 : a2b[r.at - 1]! + 1 });
  }
  return out;
}

/** The server text with each region showing the file's version: what the file should convert to. */
export const viewOf = (S: string, regions: Region[]): string => {
  const L = S.split('\n');
  for (const r of [...regions].sort((a, b) => b.at - a.at)) L.splice(r.at, r.len, ...r.file);
  return L.join('\n');
};

/** The regions' lines in view coordinates. */
export const viewRanges = (regions: Region[]): { a0: number; a1: number }[] => {
  let shift = 0;
  return [...regions].sort((a, b) => a.at - b.at).map((r) => {
    const v = { a0: r.at + shift, a1: r.at + shift + r.file.length };
    shift += r.file.length - r.len;
    return v;
  });
};

/** A view line index as a server line index. */
export const toServer = (regions: Region[], vi: number): number => {
  let shift = 0;
  for (const r of [...regions].sort((a, b) => a.at - b.at)) if (r.at + shift + r.file.length <= vi) shift += r.file.length - r.len;
  return vi - shift;
};

/** One text the sync knew: the file and its server form, and where it came from. */
export interface Known {
  file: string;
  server: string;
  from: 'adopt' | 'file' | 'server';
}

/** How long the put-back check may take on one save; past it the save is a suggestion. */
export const PUT_BACK_BUDGET_MS = 2_000;

const tokens = (s: string) => s.split(/(\s+)/).filter((x) => x !== '');
const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const WORD = /[\p{L}\p{N}]+/gu;

/**
 * The put-backs in a file save: ranges of B (the last agreed text) where the file X puts a passage back exactly as it
 * was before one of the recent edits (hers, written in from the server, or an agent's, read from the file), or drops
 * lines she just added that no new line rewords. A passage the file still has elsewhere was moved, not removed.
 */
export function putBacks(known: Known[], B: string, X: string, recent = 30, budgetMs = PUT_BACK_BUDGET_MS, clock: () => number = () => performance.now()): Forced[] | 'over' {
  const until = clock() + budgetMs;
  const Bl = B.split('\n');
  const Xl = X.split('\n');
  const bx = lineDiff(Bl, Xl);
  const out: Forced[] = [];
  const xOf = (c0: number, c1: number): [number, number] | null => {
    if (c0 > 0 && bx.a2b[c0 - 1]! < 0) return null;
    if (c1 < Bl.length && bx.a2b[c1]! < 0) return null;
    return [c0 === 0 ? 0 : bx.a2b[c0 - 1]! + 1, c1 >= Bl.length ? Xl.length : bx.a2b[c1]!];
  };
  // The file's lines that are new at their place: a passage moved, not removed, is found among them. A line the file
  // still has at its own old place (the same words in another passage, say) is not a move.
  const matched = new Uint8Array(Xl.length);
  for (const j of bx.a2b) if (j >= 0) matched[j] = 1;
  const inserted = (d0: number, d1: number) => new Set(Xl.filter((_, j) => !matched[j] && (j < d0 || j >= d1)));
  const elsewhere = (lines: string[], d0: number, d1: number) => {
    const rest = inserted(d0, d1);
    const words = lines.filter((l) => l.trim() !== '');
    return words.length > 0 && words.every((l) => rest.has(l));
  };
  const newInX = inserted(0, 0);
  const Bset = new Set(Bl);
  // Passages the file has elsewhere: a move, judged with the other half of it below.
  const moves: { a0: number; a1: number; lines: string[] }[] = [];
  const from = Math.max(1, known.length - recent);
  for (let i = from; i < known.length; i++) {
    if (known[i]!.from === 'adopt' || known[i - 1]!.server === known[i]!.server) continue;
    if (clock() > until) return 'over';
    // The text just before an edit came in, compared with the file over everything changed since then that touches
    // the edit, so neighbouring edits are judged together.
    const P = known[i - 1]!.server.split('\n');
    const Q = known[i]!.server.split('\n');
    const edit = lineDiff(P, Q).hunks;
    for (const h of lineDiff(P, Bl).hunks) {
      // A blank line either side: the diff may place an inserted block one blank line off.
      if (!edit.some((e) => touches(e.a0 - 1, e.a1 + 1, h.a0, h.a1))) continue;
      let e0 = h.b0;
      let e1 = h.b1;
      while (e0 > 0 && bx.a2b[e0 - 1]! < 0) e0--;
      while (e1 < Bl.length && bx.a2b[e1]! < 0) e1++;
      const d = xOf(e0, e1);
      if (!d) continue;
      const Pr = [...Bl.slice(e0, h.b0), ...P.slice(h.a0, h.a1), ...Bl.slice(h.b1, e1)];
      const Br = Bl.slice(e0, e1);
      const Fr = Xl.slice(d[0], d[1]);
      if (same(Fr, Br)) continue;
      const addedAt = [...Array(h.b1 - h.b0).keys()].map((k) => h.b0 + k).filter((i) => Bl[i]!.trim() !== '' && !P.slice(h.a0, h.a1).includes(Bl[i]!));
      const added = addedAt.map((i) => Bl[i]!);
      // Dropped: gone from its own place, and not moved to a new one.
      if (added.length && addedAt.every((i) => bx.a2b[i]! < 0 && !newInX.has(Bl[i]!))) {
        const herWords = new Set(added.join(' ').match(WORD) ?? []);
        const rework = Fr.filter((l) => l.trim() !== '' && !Bset.has(l)).some((l) => {
          const w = l.match(WORD) ?? [];
          const hit = w.filter((x) => herWords.has(x));
          return w.length > 0 && (hit.length / w.length >= 0.5 || hit.filter((x) => x.length >= 4).length >= 2);
        });
        if (!rework) {
          out.push({ a0: h.b0, a1: h.b1, drop: true, kind: 'putback' });
          continue;
        }
      }
      // The passage as it was, perhaps with new lines of the saver's own beside it.
      const known = new Set([...Pr, ...Br]);
      const solid = (xs: string[]) => xs.filter((l) => l.trim() !== '');
      const Fc = solid(Fr).filter((l) => known.has(l));
      // Or the edit's own lines back as they were and its new ones gone, whatever the diff paired beside them: a
      // neighbouring line the saver changed too can pull the edit into a larger region that matches neither side.
      const was = solid(P.slice(h.a0, h.a1));
      const now = solid(Bl.slice(h.b0, h.b1));
      const back = was.length > 0 && now.length > 0 && was.every((l) => Fr.includes(l)) && now.every((l) => !Fr.includes(l) && !Xl.includes(l));
      if (same(Fr, Pr) || (same(Fc, solid(Pr)) && !same(Fc, solid(Br)) && Fc.length > 0) || back) {
        if (!elsewhere(Br, d[0], d[1])) out.push({ a0: e0, a1: e1, kind: 'putback' });
        else moves.push({ a0: e0, a1: e1, lines: Br.filter((l) => l.trim() !== '') });
        continue;
      }
      // Word level: one of the changed words, and only it, put back as it was.
      const Pt = tokens(Pr.join('\n'));
      const Bt = tokens(Br.join('\n'));
      const Ft = tokens(Fr.join('\n'));
      const bf = lineDiff(Bt, Ft);
      for (const t of lineDiff(Pt, Bt).hunks) {
        if (t.b0 > 0 && bf.a2b[t.b0 - 1]! < 0) continue;
        if (t.b1 < Bt.length && bf.a2b[t.b1]! < 0) continue;
        const f0 = t.b0 === 0 ? 0 : bf.a2b[t.b0 - 1]! + 1;
        const f1 = t.b1 >= Bt.length ? Ft.length : bf.a2b[t.b1]!;
        const Fs = Ft.slice(f0, f1);
        const Ps = Pt.slice(t.a0, t.a1);
        const Bs = Bt.slice(t.b0, t.b1);
        if (!same(Fs, Bs) && same(Fs, Ps) && Bs.some((x) => /\S/.test(x))) {
          out.push({ a0: e0, a1: e1, kind: 'putback' });
          break;
        }
      }
    }
  }
  // A move's removal and its insertion are one change: when the insertion is held back as a put-back, so is the
  // removal, or the passage would be gone from both places.
  for (const m of moves) {
    const held = out.some((f) => {
      const d = xOf(f.a0, f.a1);
      if (!d) return false;
      const there = new Set(Xl.slice(d[0], d[1]));
      return m.lines.every((l) => there.has(l));
    });
    if (held && !out.some((f) => f.a0 === m.a0 && f.a1 === m.a1)) out.push({ a0: m.a0, a1: m.a1, kind: 'putback' });
  }
  return out;
}
