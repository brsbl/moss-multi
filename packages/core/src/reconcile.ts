// The identity-preserving two-tier reconcile (A§14, A§17 step 4; SP12), re-derived on Lexical 0.48 from moss-collab's
// tree-markdown reconcile. Run inside an update of an editor bound to the live doc's mirror, it edits the existing
// tree into the target tree in place: a child whose whole subtree matches is untouched, a child whose identity
// matches is updated in place (text by a character diff in the same Yjs items), and only children the target
// lacks or adds are removed or created (an unchanged child moved across another is refused). The V1 binding then emits ops for what changed alone, so untouched items,
// the comment anchors on them and a peer's concurrent insert into them survive. The caller verifies the result.
import { $getNodeByKey, $getRoot, $isElementNode, $isTextNode, $parseSerializedNode, type ElementNode, type LexicalNode, type NodeKey } from 'lexical';
import { diffText, SERVER_CELL_BUDGET } from './text-diff.ts';

export type SerializedNode = Record<string, unknown>;

// ===== PROBE (T9.58f reconcile-pairing-2; never merged): the pairing and the text edit under test, chosen at run time. =====
/**
 * stock: the code as it is (1 + shared ends over the longer length, heaviest sum).
 * kept: the first round's fifth pairing (1/1024 + the characters of the old block's words that survive: leading and
 *   trailing words, inner runs of two or more; heaviest sum).
 * kept-tie: kept, with today's letter measure as the tie-break among pairs that keep nothing, scaled under one character.
 * kept-share: kept as a share of the old block's word characters, not an amount.
 * ruled: built to rulings 20 to 23. In order: (a) the characters of blocks that keep every word they had (a word
 *   of four letters or more corrected into a like word counts as kept); (b) the characters two blocks share, counted
 *   only where they are recognisably one block (half of the smaller one's word characters are in the other, or
 *   today's letter measure is a quarter or more); (c) today's letter measure.
 * ruled-exact: ruled, with (a) read to the letter: every word must be in the other block as it was.
 */
export type PairMode = 'stock' | 'kept' | 'kept-tie' | 'kept-share' | 'ruled' | 'ruled-exact' | 'order';
/**
 * How a paired text node is edited:
 * diff: letter by letter, as today.
 * whole: the first round's rule: a text that keeps none of its words (by the kept measure) and no run of 8 characters
 *   has every character replaced; any other is edited letter by letter.
 * words: word by word: a word both texts hold in order stays, a word corrected into a like word is edited by its
 *   letters, and every other changed run is replaced whole, so no stray letter of a replaced word survives.
 * gated: words, where the two are recognisably one text (the words kept are a quarter or more of the smaller text's);
 *   a text replaced by another has every character replaced, so nothing of it survives.
 */
/**
 * strict (T9.64 order-first): gated, with a word counted as corrected only when it gained or lost an ending, has the
 *   same letters in another order, differs only by accents or case, or keeps four fifths of the longer one's letters;
 *   any other changed word is replaced whole ("Kim" to "Tim", "Tent" to "Test", "2025" to "2026").
 */
export type EditMode = 'diff' | 'whole' | 'words' | 'gated' | 'strict';
export const PROBE: {
  mode: PairMode;
  unrelated: EditMode;
  /** Node state (`$`) is re-applied in place and is no part of what a node is. */
  stateUpdatable: boolean;
  /** ruled: the share of the smaller block's word characters two blocks must share to count as one block. */
  gate: number;
  /** ruled: today's letter measure at or over which two blocks count as one block. */
  letters: number;
  /** gated: the share of the smaller text's word characters a word edit must keep for the two to be one text. */
  same: number;
  log: ((entry: Record<string, unknown>) => void) | null;
  /** T9.64: a write the pairing makes refused (409) is tried once more with today's pairing (the edit stays). */
  retryToday: boolean;
} = { mode: 'order', unrelated: 'strict', stateUpdatable: false, gate: 0.5, letters: 0.25, same: 0.25, log: null, retryToday: true };
const PAIR_WORTH = 1 / 1024;

/** Words read for the kept modes: a block longer than this is read by its first and last halves of it. */
const KEPT_WORDS = 256;
const UNSPACED = '\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Thai}\\p{sc=Lao}\\p{sc=Khmer}\\p{sc=Myanmar}';
/** A word: a run of letters, digits and marks; a character of a script written without spaces is a word of its own. */
const WORD_SOURCE = `[${UNSPACED}]|(?:(?![${UNSPACED}])[\\p{L}\\p{N}\\p{M}])+`;
const wordPattern = () => new RegExp(WORD_SOURCE, 'gu');
const HAS_WORD = /[\p{L}\p{N}\p{M}]/u;

interface Kept {
  words: string[];
  pairs: Map<string, number>;
  counts: Map<string, number>;
}

function keptOf(text: string): Kept {
  let words: string[] = [];
  for (const [word] of text.matchAll(wordPattern())) words.push(word.toLowerCase());
  if (words.length > KEPT_WORDS) words = [...words.slice(0, KEPT_WORDS / 2), ...words.slice(-KEPT_WORDS / 2)];
  const pairs = new Map<string, number>();
  for (let k = 0; k + 1 < words.length; k++) {
    const key = `${words[k]}\u0000${words[k + 1]}`;
    pairs.set(key, (pairs.get(key) ?? 0) + 1);
  }
  const counts = new Map<string, number>();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  return { words, pairs, counts };
}

/** The first round's measure: leading words, trailing words and inner runs of two or more of `a`'s words that `b` holds. */
function keptChars(a: Kept, b: Kept): number {
  const n = a.words.length;
  const limit = Math.min(n, b.words.length);
  let lead = 0;
  while (lead < limit && a.words[lead] === b.words[lead]) lead++;
  let trail = 0;
  while (trail < limit - lead && a.words[n - 1 - trail] === b.words[b.words.length - 1 - trail]) trail++;
  let chars = 0;
  for (let k = 0; k < lead; k++) chars += a.words[k]!.length;
  for (let k = n - trail; k < n; k++) chars += a.words[k]!.length;
  const spent = new Map<string, number>();
  let counted = lead - 1;
  for (let k = lead; k + 1 < n - trail; k++) {
    const key = `${a.words[k]}\u0000${a.words[k + 1]}`;
    const used = spent.get(key) ?? 0;
    if (used >= (b.pairs.get(key) ?? 0)) continue;
    spent.set(key, used + 1);
    if (counted < k) chars += a.words[k]!.length;
    chars += a.words[k + 1]!.length;
    counted = k + 1;
  }
  if (n <= 2) {
    let lone = 0;
    const taken = new Map<string, number>();
    for (const word of a.words) {
      const used = taken.get(word) ?? 0;
      if (used >= (b.counts.get(word) ?? 0)) continue;
      taken.set(word, used + 1);
      lone += word.length;
    }
    chars = Math.max(chars, lone);
  }
  return chars;
}

/** ruled: a block's words as sorted ids (a word's id is the same in every block of one reconcile), and their characters. */
interface Bag {
  ids: Int32Array;
  chars: number;
}
/** Word ids and each id's length, shared by the blocks of one child list. */
interface Lexicon {
  ids: Map<string, number>;
  lengths: number[];
  texts: string[];
}

function bagOf(text: string, lexicon: Lexicon): Bag {
  const found: number[] = [];
  let chars = 0;
  for (const [raw] of text.matchAll(wordPattern())) {
    const word = raw.toLowerCase();
    let id = lexicon.ids.get(word);
    if (id === undefined) {
      id = lexicon.lengths.length;
      lexicon.ids.set(word, id);
      lexicon.lengths.push(word.length);
      lexicon.texts.push(word);
    }
    found.push(id);
    chars += word.length;
  }
  return { ids: Int32Array.from(found).sort(), chars };
}

/** The characters of the words two blocks share, each word as often as both hold it. */
function sharedChars(a: Int32Array, b: Int32Array, lengths: readonly number[]): number {
  let i = 0;
  let j = 0;
  let shared = 0;
  while (i < a.length && j < b.length) {
    const x = a[i]!;
    const y = b[j]!;
    if (x === y) {
      shared += lengths[x]!;
      i++;
      j++;
    } else if (x < y) i++;
    else j++;
  }
  return shared;
}

/** Corrections one block may hold and still count as keeping every word. */
const CORRECTED_WORDS = 4;

/**
 * A word that gained or lost an ending: both of four letters or more, one beginning with the other ("plan" and
 * "plans", "goals" and "goal"). Words that differ inside ("then" and "them") are other words.
 */
const likeWords = (a: string, b: string): boolean => a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a));

/**
 * Whether `a` keeps every word it had in `b`: each of its words is in `b`, or (for at most CORRECTED_WORDS of them)
 * is corrected into a like word of `b` that no other word of `a` took.
 */
function keepsEveryWord(a: Bag, b: Bag, lexicon: Lexicon): boolean {
  if (a.chars === 0) return false;
  const missing: number[] = [];
  const spare: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.ids.length || j < b.ids.length) {
    const x = i < a.ids.length ? a.ids[i]! : Infinity;
    const y = j < b.ids.length ? b.ids[j]! : Infinity;
    if (x === y) {
      i++;
      j++;
    } else if (x < y) {
      if (missing.push(x) > CORRECTED_WORDS) return false;
      i++;
    } else {
      spare.push(y);
      j++;
    }
  }
  const taken = new Set<number>();
  for (const id of missing) {
    const word = lexicon.texts[id]!;
    const at = spare.findIndex((other, k) => !taken.has(k) && likeWords(word, lexicon.texts[other]!));
    if (at < 0) return false;
    taken.add(at);
  }
  return true;
}

/** Shared prefix plus suffix, in characters. */
function sharedEnds(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < limit && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < limit - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return prefix + suffix;
}

/** What a pair is worth, most important first; a sum of pairs is compared in that order. */
type Worth = readonly [whole: number, amount: number, letters: number];

/**
 * ruled: (a) a block that keeps every word it had counts its characters first, so it never loses its place to blocks
 * that keep a part of theirs; (b) then the characters the two share, where they are recognisably one block; (c) then
 * today's letter measure, which also orders the pairs that keep nothing.
 */
function ruledWorth(a: Bag, b: Bag, textA: string, textB: string, lexicon: Lexicon): Worth {
  const shared = sharedChars(a.ids, b.ids, lexicon.lengths);
  const small = Math.min(a.chars, b.chars);
  const like = likeness(textA, textB);
  const byWords = small > 0 && shared >= PROBE.gate * small;
  const byLetters = like >= PROBE.letters;
  const amount = byWords ? shared : byLetters ? sharedEnds(textA, textB) : 0;
  const every = PROBE.mode === 'ruled-exact' ? a.chars > 0 && shared === a.chars : keepsEveryWord(a, b, lexicon);
  return [every ? a.chars : 0, amount, 1 + Math.floor(like * 1000)];
}

/**
 * ruled: the order-keeping pairs of equal signatures whose worths sum heaviest, compared channel by channel. The
 * table and the walk back are `align`'s, with three channels in place of one number.
 */
function alignHeaviest(a: readonly string[], b: readonly string[], worth: (i: number, j: number) => Worth): Array<[number, number]> {
  const m = a.length;
  const n = b.length;
  const width = n + 1;
  const score = [0, 1, 2].map(() => new Float64Array((m + 1) * width));
  const gains = [0, 1, 2].map(() => new Float64Array(m * n));
  const pairs: Array<[number, number]> = [];
  /** Whether table cell `p` plus `gain` (cell `g` of gains, or none) is heavier than cell `q`: > 0, equal: 0. */
  const compare = (p: number, g: number, q: number): number => {
    for (let c = 0; c < 3; c++) {
      const left = score[c]![p]! + (g < 0 ? 0 : gains[c]![g]!);
      const right = score[c]![q]!;
      if (left !== right) return left > right ? 1 : -1;
    }
    return 0;
  };
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      const at = i * width + j;
      const down = at + width;
      const right = at + 1;
      let best = compare(down, -1, right) >= 0 ? down : right;
      let gain = -1;
      if (a[i] === b[j]) {
        const w = worth(i, j);
        for (let c = 0; c < 3; c++) gains[c]![i * n + j] = w[c]!;
        if (compare(down + 1, i * n + j, best) >= 0) {
          best = down + 1;
          gain = i * n + j;
        }
      }
      for (let c = 0; c < 3; c++) score[c]![at] = score[c]![best]! + (gain < 0 ? 0 : gains[c]![gain]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    const at = i * width + j;
    if (a[i] === b[j] && compare(at + width + 1, i * n + j, at) === 0) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (compare(at + width, -1, at + 1) >= 0) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

// ===== T9.64 order-first (never merged): anchors inside a gap, then today's pairing between them. =====
/** A pair is recognisably one block at or over this likeness (words or letters, see `orderLikeness`). */
const ORDER_STRONG = 0.5;
/** An anchor is clear of a rival on its row or column whose likeness is under this share of its own. */
const ORDER_CLEAR = 2 / 3;
/** Today's measure of shared start and end at or over which a rival that today's measure prefers defers the anchor. */
const ORDER_TODAY_RIVAL = 0.25;
/** ...when that rival also shares at least this much of its words (a shared last word alone does not defer). */
const ORDER_TODAY_RIVAL_WORDS = 1 / 3;

/** FNV-1a over a word's code units. */
function wordHash(word: string): number {
  let h = 0x811c9dc5;
  for (let k = 0; k < word.length; k++) h = Math.imul(h ^ word.charCodeAt(k), 0x01000193);
  return h >>> 0;
}

/** A block's words, lower-cased, as sorted keys (hash and length in one number), and their characters. No table. */
interface OrderBag {
  keys: Float64Array;
  chars: number;
}

function orderBagOf(text: string): OrderBag {
  const keys: number[] = [];
  let chars = 0;
  for (const [raw] of text.matchAll(wordPattern())) {
    const word = raw.toLowerCase();
    const length = Math.min(word.length, 0xffff);
    keys.push(wordHash(word) * 0x10000 + length);
    chars += word.length;
  }
  return { keys: Float64Array.from(keys).sort(), chars };
}

/** The characters of the words two bags share, each as often as both hold it. */
function orderShared(a: Float64Array, b: Float64Array): number {
  let i = 0;
  let j = 0;
  let shared = 0;
  while (i < a.length && j < b.length) {
    const x = a[i]!;
    const y = b[j]!;
    if (x === y) {
      shared += x % 0x10000;
      i++;
      j++;
    } else if (x < y) i++;
    else j++;
  }
  return shared;
}

/**
 * How alike two blocks of one kind are, in [0, 1], the same read from either side: the larger of the share of word
 * characters they have in common (twice the shared over both) and today's measure of shared start and end.
 */
function orderLikeness(a: OrderBag, b: OrderBag, textA: string, textB: string): { like: number; shared: number; ends: number; words: number } {
  const shared = orderShared(a.keys, b.keys);
  const words = a.chars + b.chars > 0 ? (2 * shared) / (a.chars + b.chars) : 0;
  const ends = likeness(textA, textB);
  return { like: Math.max(words, ends), shared, ends, words };
}

/** Whether the old text keeps every word it had in the new one (up to CORRECTED_WORDS of them with a changed ending). */
function orderKeepsEveryWord(oldText: string, newText: string): boolean {
  const words = (text: string) => [...text.matchAll(wordPattern())].map(([word]) => word.toLowerCase());
  const had = words(oldText);
  if (!had.length) return false;
  const spare = new Map<string, number>();
  for (const word of words(newText)) spare.set(word, (spare.get(word) ?? 0) + 1);
  const missing: string[] = [];
  for (const word of had) {
    const count = spare.get(word) ?? 0;
    if (count > 0) spare.set(word, count - 1);
    else if (missing.push(word) > CORRECTED_WORDS) return false;
  }
  for (const word of missing) {
    const like = [...spare.entries()].find(([other, count]) => count > 0 && likeWords(word, other));
    if (!like) return false;
    spare.set(like[0], like[1] - 1);
  }
  return true;
}

export interface OrderAnchor {
  i: number;
  j: number;
  like: number;
  shared: number;
  every: number;
  chosen?: boolean;
}

/**
 * T9.64 order-first: the pairs of one gap (between two unchanged blocks). Anchors first: a pair of one kind that is
 * recognisably one block (likeness at or over ORDER_STRONG), clear of every rival on its row and column (each under
 * ORDER_CLEAR of its likeness), and not beaten by a rival under today's own measure where that rival reads as alike by
 * it (ORDER_TODAY_RIVAL). Where anchors cross, the order-keeping set is kept that is heaviest by, in order, the characters of old
 * blocks that keep every word they had, the characters of the words the pairs keep, and their likeness. The anchors
 * are fixed points; between them (and with none, across the whole gap) the gap is paired exactly as today.
 */
function orderPairs(
  idsL: readonly string[],
  idsT: readonly string[],
  textL: (i: number) => string,
  textT: (j: number) => string,
  today: (i: number, j: number) => number,
  log?: (anchors: OrderAnchor[]) => void,
): Array<[number, number]> {
  const m = idsL.length;
  const n = idsT.length;
  if (m * n > WEIGHED_CELL_BUDGET) return align(idsL, idsT, today);
  const bagsL = new Array<OrderBag | undefined>(m);
  const bagsT = new Array<OrderBag | undefined>(n);
  // Every pair of one kind: its likeness and today's measure (-1 for two kinds).
  const like = new Float64Array(m * n).fill(-1);
  const ends = new Float64Array(m * n).fill(-1);
  const shared = new Float64Array(m * n);
  /** The likeness of pairs whose old block keeps every word it had, as it was (-1 for the others). */
  const likeEvery = new Float64Array(m * n).fill(-1);
  /** Today's measure of pairs that also share a third of their words (-1 for the others). */
  const endsWordy = new Float64Array(m * n).fill(-1);
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < n; j++) {
      if (idsL[i] !== idsT[j]) continue;
      const a = (bagsL[i] ??= orderBagOf(textL(i)));
      const b = (bagsT[j] ??= orderBagOf(textT(j)));
      const measured = orderLikeness(a, b, textL(i), textT(j));
      like[i * n + j] = measured.like;
      ends[i * n + j] = measured.ends;
      if (measured.words >= ORDER_TODAY_RIVAL_WORDS) endsWordy[i * n + j] = measured.ends;
      shared[i * n + j] = measured.shared;
      if (a.chars > 0 && measured.shared === a.chars) likeEvery[i * n + j] = measured.like;
    }
  }
  // Per row and per column, the highest and second highest of each measure and where the highest is.
  const tops = (values: Float64Array, lines: number, across: number, cellOf: (line: number, k: number) => number) => {
    const first = new Float64Array(lines).fill(-1);
    const second = new Float64Array(lines).fill(-1);
    const at = new Int32Array(lines).fill(-1);
    for (let line = 0; line < lines; line++) {
      for (let k = 0; k < across; k++) {
        const cell = cellOf(line, k);
        const value = values[cell]!;
        if (value > first[line]!) {
          second[line] = first[line]!;
          first[line] = value;
          at[line] = cell;
        } else if (value > second[line]!) second[line] = value;
      }
    }
    /** The highest value on `line` leaving out `cell`. */
    return (line: number, cell: number) => (at[line] === cell ? second[line]! : first[line]!);
  };
  const likeInRow = tops(like, m, n, (i, k) => i * n + k);
  const likeInCol = tops(like, n, m, (j, k) => k * n + j);
  const endsInRow = tops(endsWordy, m, n, (i, k) => i * n + k);
  const endsInCol = tops(endsWordy, n, m, (j, k) => k * n + j);
  const everyInRow = tops(likeEvery, m, n, (i, k) => i * n + k);
  const everyInCol = tops(likeEvery, n, m, (j, k) => k * n + j);
  const found: OrderAnchor[] = [];
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < n; j++) {
      const cell = i * n + j;
      const own = like[cell]!;
      if (own < ORDER_STRONG) continue;
      // Clear: no rival on its row or column is nearly as alike, unless (ruling 20) this old block keeps every word it
      // had and every such rival is less alike and keeps only a part of its words...
      const rivalLike = Math.max(likeInRow(i, cell), likeInCol(j, cell));
      if (rivalLike >= ORDER_CLEAR * own) {
        const keepsEvery = likeEvery[cell]! >= 0;
        const rivalEvery = Math.max(everyInRow(i, cell), everyInCol(j, cell));
        if (!keepsEvery || rivalLike >= own || rivalEvery >= ORDER_CLEAR * own) continue;
      }
      // ...and no rival is preferred by today's own measure while recognisably alike by it and by its words.
      const rival = Math.max(endsInRow(i, cell), endsInCol(j, cell));
      if (rival >= ORDER_TODAY_RIVAL && rival > ends[cell]!) continue;
      found.push({ i, j, like: own, shared: shared[cell]!, every: 0 });
    }
  }
  const anchors = found;
  for (const anchor of anchors) anchor.every = orderKeepsEveryWord(textL(anchor.i), textT(anchor.j)) ? bagsL[anchor.i]!.chars : 0;
  // The heaviest order-keeping set of anchors (they are one to one; `found` is in row order).
  const worth = (k: number) => [anchors[k]!.every, anchors[k]!.shared, anchors[k]!.like] as const;
  const best: Array<readonly number[]> = [];
  const back = new Int32Array(anchors.length).fill(-1);
  const heavier = (x: readonly number[], y: readonly number[]) => {
    for (let c = 0; c < 3; c++) if (x[c] !== y[c]) return x[c]! > y[c]!;
    return false;
  };
  for (let k = 0; k < anchors.length; k++) {
    let total: readonly number[] = worth(k);
    for (let p = 0; p < k; p++) {
      if (anchors[p]!.j >= anchors[k]!.j || anchors[p]!.i >= anchors[k]!.i) continue;
      const via = best[p]!.map((value, c) => value + worth(k)[c]!);
      if (heavier(via, total)) {
        total = via;
        back[k] = p;
      }
    }
    best.push(total);
  }
  let last = -1;
  for (let k = 0; k < anchors.length; k++) if (last < 0 || heavier(best[k]!, best[last]!)) last = k;
  const chosen: OrderAnchor[] = [];
  for (let k = last; k >= 0; k = back[k]!) chosen.push(anchors[k]!);
  chosen.reverse();
  for (const anchor of chosen) anchor.chosen = true;
  log?.(anchors);
  // Between the anchors, and around them, today's pairing.
  const pairs: Array<[number, number]> = [];
  let prevI = -1;
  let prevJ = -1;
  for (const { i, j } of [...chosen, { i: m, j: n }]) {
    const fromI = prevI + 1;
    const fromJ = prevJ + 1;
    if (i > fromI && j > fromJ) {
      for (const [x, y] of align(idsL.slice(fromI, i), idsT.slice(fromJ, j), (x, y) => today(fromI + x, fromJ + y))) pairs.push([fromI + x, fromJ + y]);
    }
    if (i < m) pairs.push([i, j]);
    prevI = i;
    prevJ = j;
  }
  return pairs;
}
// ===== end of the PROBE's pairing functions =====

/**
 * A crossing move: an unchanged subtree the order-keeping pairs cannot keep, which would be removed and created anew,
 * losing its items, the anchors on them and a peer's insert into them. Thrown before anything is written.
 */
export class CrossingMove extends Error {
  constructor() {
    super('an unchanged block moved past another; a move cannot keep its identity');
    this.name = 'CrossingMove';
  }
}

/** A decorator whose payload lives outside the tree (A§10.10): its JSON keys, and how to write them in place. */
export interface PayloadReconciler {
  keys: readonly string[];
  /** Writes the target's payload to the node's own payload. */
  $write(node: LexicalNode, target: SerializedNode): void;
  /** Re-applies the target's other props (a code block's language, a formula's result) to the node in place. */
  $writeProps(node: LexicalNode, target: SerializedNode): void;
}

export interface ReconcileOptions {
  /**
   * By node type. A payload decorator's identity is its type alone: a changed payload is written to the same node's
   * payload and its other props are updated in place, so it keeps its node and payload id.
   */
  payloads?: Readonly<Record<string, PayloadReconciler>>;
}

/** One replaced run of a text node, in the node's original offsets. */
interface Splice {
  at: number;
  remove: number;
  insert: string;
}

/** Text edits still to apply, each node's remaining runs right to left. */
type PendingText = Array<{ key: NodeKey; splices: Splice[] }>;

/**
 * The remaining text edits of a reconcile, to run in later editor updates until it returns false. The V1 binding
 * turns a text change within one update into a single prefix/suffix splice, so a node changed in several places
 * takes one update per changed run, or the unchanged text between the runs would get new items.
 */
export type $ReconcileRest = () => boolean;

/** Own props `updateFromJSON` re-applies in place, by kind and by type. */
const ELEMENT_UPDATABLE = ['format', 'indent', 'direction', 'textFormat', 'textStyle'];
const TEXT_UPDATABLE = ['text', 'format', 'style', 'mode', 'detail'];
const TYPE_UPDATABLE: Readonly<Record<string, readonly string[]>> = {
  listitem: ['value', 'checked'],
  list: ['start'],
  heading: ['tag'],
  link: ['url', 'rel', 'target', 'title'],
  autolink: ['url', 'rel', 'target', 'title', 'isUnlinked'],
};

/** Cells in one child-alignment table; past it, children align on signatures unique to both sides. */
const CHILD_CELL_BUDGET = 1_000_000;
/** Cells weighed by text likeness (each a prefix/suffix scan); a larger gap aligns by identity alone. */
const WEIGHED_CELL_BUDGET = 10_000;

/** JSON with sorted keys, so signatures do not depend on key order. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(record).sort()) {
    if (record[key] === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${stableStringify(record[key])}`);
  }
  return `{${parts.join(',')}}`;
}

type Kind = 'element' | 'text' | 'other';

const ownOf = (json: SerializedNode): SerializedNode => {
  const own = { ...json };
  delete own.children;
  return own;
};
const $ownOfNode = (node: LexicalNode): SerializedNode => ownOf(node.exportJSON() as SerializedNode);
const kindOf = (json: SerializedNode): Kind => (Array.isArray(json.children) ? 'element' : typeof json.text === 'string' ? 'text' : 'other');
const $kindOfNode = (node: LexicalNode): Kind => ($isElementNode(node) ? 'element' : $isTextNode(node) ? 'text' : 'other');
const childrenOf = (json: SerializedNode): SerializedNode[] => (Array.isArray(json.children) ? (json.children as SerializedNode[]) : []);

const pick = (own: SerializedNode, keys: readonly string[]) => keys.map((key) => own[key]);

/** Type plus every own prop that cannot be re-applied in place: equal identities reconcile without replacement. */
function identityOf(own: SerializedNode, kind: Kind, options: ReconcileOptions): string {
  const type = String(own.type);
  if (kind === 'other' && options.payloads?.[type]) return stableStringify({ type });
  const copy = { ...own };
  const excluded = [
    ...(kind === 'text' ? TEXT_UPDATABLE : kind === 'element' ? ELEMENT_UPDATABLE : []),
    ...(kind === 'other' ? [] : (TYPE_UPDATABLE[type] ?? [])),
  ];
  for (const key of excluded) delete copy[key];
  if (PROBE.stateUpdatable && kind !== 'other') delete copy.$;
  return stableStringify(copy);
}

export function fullOf(json: SerializedNode): string {
  const own = stableStringify(ownOf(json));
  return Array.isArray(json.children) ? `${own}[${childrenOf(json).map(fullOf).join(',')}]` : own;
}

function $fullOfNode(node: LexicalNode): string {
  const own = stableStringify($ownOfNode(node));
  return $isElementNode(node) ? `${own}[${node.getChildren().map($fullOfNode).join(',')}]` : own;
}

/** Shared prefix plus suffix over the longer length: how alike two texts are, in [0, 1]. */
function likeness(a: string, b: string): number {
  const max = Math.max(a.length, b.length);
  if (max === 0) return 1;
  const limit = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < limit && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < limit - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return (prefix + suffix) / max;
}

/** Pairs on signatures that occur once on each side, kept where their order agrees (a longest increasing run). */
function alignUnique(a: readonly string[], b: readonly string[]): Array<[number, number]> {
  const count = new Map<string, [number, number, number]>();
  a.forEach((sig, i) => {
    const entry = count.get(sig) ?? [0, 0, i];
    entry[0]++;
    entry[2] = i;
    count.set(sig, entry);
  });
  b.forEach((sig) => {
    const entry = count.get(sig);
    if (entry) entry[1]++;
  });
  const candidates: Array<[number, number]> = [];
  b.forEach((sig, j) => {
    const entry = count.get(sig);
    if (entry && entry[0] === 1 && entry[1] === 1) candidates.push([entry[2], j]);
  });
  // Longest increasing subsequence on the a-side index (candidates are in b order).
  const tails: number[] = [];
  const back = new Array<number>(candidates.length).fill(-1);
  candidates.forEach(([i], k) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (candidates[tails[mid]!]![0] < i) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) back[k] = tails[lo - 1]!;
    tails[lo] = k;
  });
  const pairs: Array<[number, number]> = [];
  for (let k = tails.length ? tails[tails.length - 1]! : -1; k >= 0; k = back[k]!) pairs.push(candidates[k]!);
  return pairs.reverse();
}

/**
 * An order-preserving alignment of `a` and `b`, as index pairs increasing on both sides: common prefix and suffix,
 * then the heaviest common subsequence of the middle while its table fits, weighting each pair by `weight` (1 when
 * absent). Past the budget the middle aligns on unique signatures.
 */
export function align(a: readonly string[], b: readonly string[], weigh?: (i: number, j: number) => number): Array<[number, number]> {
  const weight = weigh && a.length * b.length <= WEIGHED_CELL_BUDGET ? weigh : undefined;
  const limit = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < limit && a[prefix] === b[prefix] && !weight) prefix++;
  let suffix = 0;
  while (suffix < limit - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix] && !weight) suffix++;
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < prefix; i++) pairs.push([i, i]);
  const m = a.length - prefix - suffix;
  const n = b.length - prefix - suffix;
  if (m > 0 && n > 0) {
    if ((m + 1) * (n + 1) <= CHILD_CELL_BUDGET) {
      const score: Float64Array[] = Array.from({ length: m + 1 }, () => new Float64Array(n + 1));
      const gain = (i: number, j: number) => (a[prefix + i] === b[prefix + j] ? (weight ? weight(prefix + i, prefix + j) : 1) : 0);
      for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
          const g = gain(i, j);
          score[i]![j] = Math.max(score[i + 1]![j]!, score[i]![j + 1]!, g > 0 ? g + score[i + 1]![j + 1]! : 0);
        }
      }
      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        const g = gain(i, j);
        if (g > 0 && score[i]![j] === g + score[i + 1]![j + 1]!) {
          pairs.push([prefix + i, prefix + j]);
          i++;
          j++;
        } else if (score[i + 1]![j]! >= score[i]![j + 1]!) {
          i++;
        } else {
          j++;
        }
      }
    } else {
      for (const [i, j] of alignUnique(a.slice(prefix, prefix + m), b.slice(prefix, prefix + n))) pairs.push([prefix + i, prefix + j]);
    }
  }
  for (let s = suffix; s > 0; s--) pairs.push([a.length - s, b.length - s]);
  return pairs;
}

/** The changed runs of `current` to `target`, by a character diff that stays sparse past its table. */
function splicesOf(current: string, target: string): Splice[] {
  const splices: Splice[] = [];
  let at = 0;
  let open: Splice | null = null;
  for (const op of diffText(current, target, SERVER_CELL_BUDGET, true)) {
    if ('retain' in op) {
      open = null;
      at += op.retain;
      continue;
    }
    if (!open) {
      open = { at, remove: 0, insert: '' };
      splices.push(open);
    }
    if ('delete' in op) {
      open.remove += op.delete;
      at += op.delete;
    } else {
      open.insert += op.insert;
    }
  }
  return splices;
}

const applySplice = (text: string, { at, remove, insert }: Splice) => text.slice(0, at) + insert + text.slice(at + remove);

// ===== PROBE: the text edits under test =====
/** PROBE (whole): a text that keeps a run of this many characters keeps text, whatever its words. */
const KEPT_RUN = 8;
/** The longest run of a text of `length` characters that `splices` (in order) leave as it is. */
function longestKept(length: number, splices: readonly Splice[]): number {
  let longest = 0;
  let at = 0;
  for (const splice of splices) {
    longest = Math.max(longest, splice.at - at);
    at = splice.at + splice.remove;
  }
  return Math.max(longest, length - at);
}

interface Token {
  at: number;
  end: number;
  text: string;
}

function tokensOf(text: string): Token[] {
  const tokens: Token[] = [];
  for (const match of text.matchAll(wordPattern())) tokens.push({ at: match.index, end: match.index + match[0].length, text: match[0] });
  return tokens;
}

/**
 * The code unit that stands for word number `id` in an alignment, computed (no table at load): none a space, a line end
 * or a surrogate, which the text diff reads specially. Null past the last one.
 */
function symbolOf(id: number): number | null {
  let code = 0x100 + id;
  if (code >= 0x2000) code += 11;
  if (code >= 0x2028) code += 2;
  if (code >= 0x3000) code += 1;
  if (code >= 0xd800) code += 0x800;
  return code <= 0xffff ? code : null;
}

/**
 * The words two texts hold in the same order, as index pairs: the text diff's own alignment (and its budgets), run
 * over one symbol per distinct word. Null when the texts hold more distinct words than there are symbols.
 */
function alignWords(a: readonly Token[], b: readonly Token[]): Array<[number, number]> | null {
  const ids = new Map<string, number>();
  const encode = (tokens: readonly Token[]): string | null => {
    const codes: number[] = [];
    for (const token of tokens) {
      let id = ids.get(token.text);
      if (id === undefined) {
        id = ids.size;
        if (symbolOf(id) === null) return null;
        ids.set(token.text, id);
      }
      codes.push(symbolOf(id)!);
    }
    let out = '';
    for (let k = 0; k < codes.length; k += 4096) out += String.fromCharCode(...codes.slice(k, k + 4096));
    return out;
  };
  const left = encode(a);
  const right = left === null ? null : encode(b);
  if (left === null || right === null) return null;
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  for (const op of diffText(left, right, SERVER_CELL_BUDGET, true)) {
    if ('retain' in op) {
      for (let k = 0; k < op.retain; k++) pairs.push([i + k, j + k]);
      i += op.retain;
      j += op.retain;
    } else if ('delete' in op) i += op.delete;
    else j += op.insert.length;
  }
  // The diff leaves a trailing retain out.
  while (i < a.length && j < b.length) pairs.push([i++, j++]);
  return pairs;
}

/** A word corrected into a like word: two thirds of the longer survive a letter diff, or one begins with the other (three letters or more). */
function correctedWord(a: string, b: string): Splice[] | null {
  const splices = splicesOf(a, b);
  const kept = a.length - splices.reduce((sum, splice) => sum + splice.remove, 0);
  const longer = Math.max(a.length, b.length);
  const shorter = Math.min(a.length, b.length);
  const begins = shorter >= 3 && (a.startsWith(b) || b.startsWith(a));
  if (PROBE.unrelated === 'strict') {
    const fold = (word: string) => word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    const sorted = (word: string) => [...word.toLowerCase()].sort().join('');
    const reordered = a.length >= 3 && a.length === b.length && sorted(a) === sorted(b);
    return kept * 5 >= longer * 4 || begins || reordered || fold(a) === fold(b) ? splices : null;
  }
  return kept * 3 >= longer * 2 || begins ? splices : null;
}

/** One step of a text edit, applied to the text as it is when its turn comes. `exact` runs must not keep or shift a letter. */
interface Step extends Splice {
  exact?: boolean;
}

/**
 * PROBE (words): the changed runs of `current` to `target`, word by word. A word both texts hold in order stays; so
 * does the text between two such words when it is the same on both sides. Between them, where both sides hold the
 * same number of words, each word corrected into a like word is edited by its letters; everything else that changed
 * is one run replaced whole.
 */
function wordSplices(current: string, target: string): Step[] | null {
  const a = tokensOf(current);
  const b = tokensOf(target);
  const aligned = alignWords(a, b);
  if (!aligned) return null;
  const steps: Step[] = [];
  /** A run replaced whole, joined to the run before it when they touch. */
  const replace = (at: number, remove: number, insert: string) => {
    if (remove === 0 && insert === '') return;
    const last = steps[steps.length - 1];
    if (last?.exact && last.at + last.remove === at) {
      last.remove += remove;
      last.insert += insert;
    } else {
      steps.push({ at, remove, insert, exact: true });
    }
  };
  let ia = 0;
  let ib = 0;
  let pa = 0;
  let pb = 0;
  for (const [i, j] of [...aligned, [a.length, b.length] as [number, number]]) {
    const endA = i < a.length ? a[i]!.at : current.length;
    const endB = j < b.length ? b[j]!.at : target.length;
    const before = current.slice(pa, endA);
    const after = target.slice(pb, endB);
    if (before !== after) {
      if (i - ia === j - ib && i > ia) {
        // As many words on each side: each in its own place, with the text around it.
        let ca = pa;
        let cb = pb;
        for (let k = 0; k <= i - ia; k++) {
          const wordA = ia + k < i ? a[ia + k]! : null;
          const wordB = ib + k < j ? b[ib + k]! : null;
          const gapA = current.slice(ca, wordA ? wordA.at : endA);
          const gapB = target.slice(cb, wordB ? wordB.at : endB);
          if (gapA !== gapB) replace(ca, gapA.length, gapB);
          if (!wordA || !wordB) break;
          if (wordA.text !== wordB.text) {
            const letters = correctedWord(wordA.text, wordB.text);
            if (letters) for (const splice of letters) steps.push({ at: wordA.at + splice.at, remove: splice.remove, insert: splice.insert });
            else replace(wordA.at, wordA.text.length, wordB.text);
          }
          ca = wordA.end;
          cb = wordB.end;
        }
      } else {
        replace(pa, before.length, after);
      }
    }
    if (i < a.length) {
      pa = a[i]!.end;
      pb = b[j]!.end;
      ia = i + 1;
      ib = j + 1;
    }
  }
  // White space both sides share at an end of an exact run stays: it is no word, and a comment does not live on it.
  const blank = (code: number) => code === 32 || code === 9 || code === 10 || code === 13 || code === 0xa0;
  for (const step of steps) {
    if (!step.exact) continue;
    let lead = 0;
    while (lead < step.remove && lead < step.insert.length && current.charCodeAt(step.at + lead) === step.insert.charCodeAt(lead) && blank(step.insert.charCodeAt(lead))) lead++;
    let trail = 0;
    while (
      trail < step.remove - lead && trail < step.insert.length - lead
      && current.charCodeAt(step.at + step.remove - 1 - trail) === step.insert.charCodeAt(step.insert.length - 1 - trail)
      && blank(step.insert.charCodeAt(step.insert.length - 1 - trail))
    ) trail++;
    step.insert = step.insert.slice(lead, step.insert.length - trail);
    step.at += lead;
    step.remove -= lead + trail;
  }
  return steps.filter((step) => step.remove > 0 || step.insert !== '');
}

/** PROBE (gated): whether the word edit `steps` keeps PROBE.same or more of the word characters of the smaller of the two texts. */
function sameText(current: string, target: string, steps: readonly Step[]): boolean {
  const words = tokensOf(current);
  let all = 0;
  let removed = 0;
  let k = 0;
  for (const word of words) {
    all += word.end - word.at;
    while (k < steps.length && steps[k]!.at + steps[k]!.remove <= word.at) k++;
    for (let s = k; s < steps.length && steps[s]!.at < word.end; s++) {
      removed += Math.max(0, Math.min(word.end, steps[s]!.at + steps[s]!.remove) - Math.max(word.at, steps[s]!.at));
    }
  }
  const other = tokensOf(target).reduce((sum, word) => sum + word.end - word.at, 0);
  return all - removed >= PROBE.same * Math.min(all, other);
}

/** What the binding writes for one update that turns `before` into `after`: one splice between their shared ends. */
function bindingSplice(before: string, after: string): Splice {
  let left = 0;
  while (left < before.length && left < after.length && before[left] === after[left]) left++;
  let right = 0;
  while (right + left < before.length && right + left < after.length && before[before.length - right - 1] === after[after.length - right - 1]) right++;
  return { at: left, remove: before.length - left - right, insert: after.slice(left, after.length - right) };
}

const FILLERS = ['0', '1', '2', '3', '4', '5', '6'];

/**
 * PROBE (words): `steps` (in text order) as the splices to apply one an update, last first. An exact run the binding
 * would write differently (it keeps a shared first or last character, or moves a run among equal characters) goes
 * through a one-character filler that shares nothing with what is around it: the run becomes the filler in one
 * update and the filler becomes the new text in the next.
 */
function inUpdates(current: string, steps: readonly Step[]): Splice[] {
  const out: Splice[] = [];
  // Steps to the right are applied first, so each step sees the text before it unchanged and the text after it final.
  let text = current;
  const applied: Splice[][] = [];
  for (let k = steps.length - 1; k >= 0; k--) {
    const step = steps[k]!;
    const removed = text.slice(step.at, step.at + step.remove);
    const next = applySplice(text, step);
    const written = bindingSplice(text, next);
    const wordy = HAS_WORD.test(removed) || HAS_WORD.test(step.insert);
    if (step.exact && wordy && (written.at !== step.at || written.remove !== step.remove)) {
      const around = [text[step.at - 1], text[step.at + step.remove], removed[0], removed[removed.length - 1], step.insert[0], step.insert[step.insert.length - 1]];
      const filler = FILLERS.find((c) => !around.includes(c))!;
      applied.push([{ at: step.at, remove: step.remove, insert: filler }, { at: step.at, remove: filler.length, insert: step.insert }]);
    } else {
      applied.push([{ at: step.at, remove: step.remove, insert: step.insert }]);
    }
    text = next;
  }
  // `applied` is in the order of application; the caller pops from the end.
  for (let k = applied.length - 1; k >= 0; k--) for (let s = applied[k]!.length - 1; s >= 0; s--) out.push(applied[k]![s]!);
  return out;
}
// ===== end of the PROBE's text edits =====

/** What a payload node's content reads as, for likeness; other nodes read as their text. */
function payloadTextOf(own: SerializedNode, options: ReconcileOptions): string | null {
  const payload = options.payloads?.[String(own.type)];
  if (!payload) return null;
  return payload.keys.map((key) => (typeof own[key] === 'string' ? own[key] : stableStringify(own[key]))).join('\n');
}

/**
 * Whether an unchanged subtree moved across an exact pair: a full signature the exact tier left unpaired on both sides
 * in different gaps, beyond what each gap could pair on its own (counting duplicates). Checked before tier 2, which
 * could take one end of such a move by identity alone.
 */
function crossesExact(liveFull: readonly string[], targetFull: readonly string[], exact: ReadonlyArray<[number, number]>): boolean {
  // Per signature, per gap: live leftovers minus target leftovers.
  const balance = new Map<string, Map<number, number>>();
  const tally = (sides: readonly string[], side: 0 | 1, sign: number) => {
    let gap = 0;
    sides.forEach((full, k) => {
      while (gap < exact.length && exact[gap]![side] < k) gap++;
      if (gap < exact.length && exact[gap]![side] === k) return;
      const gaps = balance.get(full) ?? new Map<number, number>();
      gaps.set(gap, (gaps.get(gap) ?? 0) + sign);
      balance.set(full, gaps);
    });
  };
  tally(liveFull, 0, 1);
  tally(targetFull, 1, -1);
  for (const gaps of balance.values()) {
    const counts = [...gaps.values()];
    if (counts.some((c) => c > 0) && counts.some((c) => c < 0)) return true;
  }
  return false;
}

function $reconcileChildren(parent: ElementNode, targets: SerializedNode[], options: ReconcileOptions, pending: PendingText): void {
  const live = parent.getChildren();

  // Tier 1: children whose whole subtree already matches stay untouched.
  const liveFull = live.map($fullOfNode);
  const targetFull = targets.map(fullOf);
  const exact = align(liveFull, targetFull);
  if (crossesExact(liveFull, targetFull, exact)) throw new CrossingMove();

  // Tier 2: in each gap between exact matches, children with the same identity reconcile in place, preferring the
  // pairs whose text is most alike so an edited block keeps its own items.
  const liveOwn = live.map($ownOfNode);
  const liveId = live.map((node, i) => identityOf(liveOwn[i]!, $kindOfNode(node), options));
  const targetId = targets.map((json) => identityOf(ownOf(json), kindOf(json), options));
  const liveText = live.map((node, i) => payloadTextOf(liveOwn[i]!, options) ?? node.getTextContent());
  const textOfTarget = (json: SerializedNode): string =>
    payloadTextOf(json, options) ?? (typeof json.text === 'string' ? json.text : childrenOf(json).map(textOfTarget).join(''));

  // PROBE: both sides read alike for the measures the stock code does not have (text leaves, one a line).
  const leavesOf = (json: SerializedNode): string => (typeof json.text === 'string' ? json.text : childrenOf(json).map(leavesOf).join('\n'));
  const $leavesOfNode = (node: LexicalNode): string =>
    ($isTextNode(node) ? node.getTextContent() : $isElementNode(node) ? node.getChildren().map($leavesOfNode).join('\n') : '');
  const liveLeafText: Array<string | undefined> = [];
  const targetLeafText: Array<string | undefined> = [];
  const liveLeaves = (k: number) => (liveLeafText[k] ??= payloadTextOf(liveOwn[k]!, options) ?? $leavesOfNode(live[k]!));
  const targetLeaves = (k: number) => (targetLeafText[k] ??= payloadTextOf(targets[k]!, options) ?? leavesOf(targets[k]!));
  const liveKept: Array<Kept | undefined> = [];
  const targetKept: Array<Kept | undefined> = [];
  const keptOfLive = (k: number) => (liveKept[k] ??= keptOf(liveLeaves(k)));
  const keptOfTarget = (k: number) => (targetKept[k] ??= keptOf(targetLeaves(k)));
  const lexicon: Lexicon = { ids: new Map(), lengths: [], texts: [] };
  const liveBag: Array<Bag | undefined> = [];
  const targetBag: Array<Bag | undefined> = [];
  const bagOfLive = (k: number) => (liveBag[k] ??= bagOf(liveLeaves(k), lexicon));
  const bagOfTarget = (k: number) => (targetBag[k] ??= bagOf(targetLeaves(k), lexicon));
  const mode = PROBE.mode;

  /** Target text nodes whose pair keeps nothing by the kept measure (PROBE, `whole`). */
  const wholly = new Set<number>();
  const probeWeights: Array<[number, number, number | readonly number[]]> = [];
  const match = new Map<number, { li: number; exact: boolean }>();
  const paired = new Set<number>();
  let prevL = -1;
  let prevT = -1;
  for (const [li, ti] of [...exact, [live.length, targets.length] as [number, number]]) {
    const gapL: number[] = [];
    for (let k = prevL + 1; k < li; k++) gapL.push(k);
    const gapT: number[] = [];
    for (let k = prevT + 1; k < ti; k++) gapT.push(k);
    if (gapL.length && gapT.length) {
      const gapText = gapT.map((k) => textOfTarget(targets[k]!));
      const idsL = gapL.map((k) => liveId[k]!);
      const idsT = gapT.map((k) => targetId[k]!);
      let pairs: Array<[number, number]>;
      const ruled = mode === 'ruled' || mode === 'ruled-exact';
      if (ruled && idsL.length * idsT.length <= WEIGHED_CELL_BUDGET) {
        pairs = alignHeaviest(idsL, idsT, (i, j) => {
          const worth = ruledWorth(bagOfLive(gapL[i]!), bagOfTarget(gapT[j]!), liveLeaves(gapL[i]!), targetLeaves(gapT[j]!), lexicon);
          if (PROBE.log) probeWeights.push([gapL[i]!, gapT[j]!, worth]);
          return worth;
        });
      } else if (ruled) {
        pairs = align(idsL, idsT);
      } else if (mode === 'order') {
        pairs = orderPairs(
          idsL,
          idsT,
          (i) => liveLeaves(gapL[i]!),
          (j) => targetLeaves(gapT[j]!),
          (i, j) => 1 + likeness(liveText[gapL[i]!]!, gapText[j]!),
          PROBE.log ? (anchors) => { for (const a of anchors) probeWeights.push([gapL[a.i]!, gapT[a.j]!, [Number(a.like.toFixed(3)), a.every, a.shared, a.chosen ? 1 : 0]]); } : undefined,
        );
      } else {
        const weight = (i: number, j: number): number => {
          const l = gapL[i]!;
          const t = gapT[j]!;
          let value: number;
          if (mode === 'stock') value = 1 + likeness(liveText[l]!, gapText[j]!);
          else {
            const kept = keptChars(keptOfLive(l), keptOfTarget(t));
            if (mode === 'kept') value = PAIR_WORTH + kept;
            else if (mode === 'kept-tie') value = PAIR_WORTH / 1024 + kept + (kept === 0 ? likeness(liveLeaves(l), targetLeaves(t)) / 2 : 0);
            else {
              const total = keptOfLive(l).words.reduce((sum, word) => sum + word.length, 0);
              value = PAIR_WORTH + (total ? kept / total : 0);
            }
          }
          if (PROBE.log) probeWeights.push([l, t, value]);
          return value;
        };
        pairs = align(idsL, idsT, weight);
      }
      for (const [gl, gt] of pairs) {
        match.set(gapT[gt]!, { li: gapL[gl]!, exact: false });
        paired.add(gapL[gl]!);
        if (PROBE.unrelated === 'whole' && $isTextNode(live[gapL[gl]!]!) && keptOfLive(gapL[gl]!).words.length > 0 && keptChars(keptOfLive(gapL[gl]!), keptOfTarget(gapT[gt]!)) === 0) wholly.add(gapT[gt]!);
      }
    }
    if (li < live.length && ti < targets.length) {
      match.set(ti, { li, exact: true });
      paired.add(li);
    }
    prevL = li;
    prevT = ti;
  }

  PROBE.log?.({
    parent: parent.getType(),
    live: live.map((_, i) => ({ id: liveId[i], text: liveText[i] })),
    targets: targets.map((json, i) => ({ id: targetId[i], text: textOfTarget(json) })),
    weights: probeWeights,
    match: [...match.entries()].map(([ti, hit]) => [hit.li, ti, hit.exact]),
  });

  // Within a gap too: a live subtree left unpaired that equals a target subtree left unmatched would be recreated.
  const created = new Set(targetFull.filter((_, ti) => !match.has(ti)));
  if (created.size && liveFull.some((full, li) => !paired.has(li) && created.has(full))) throw new CrossingMove();

  // Place the target's children in order: paired ones stay where they are (pairs never cross), new ones are created.
  let prev: LexicalNode | null = null;
  for (let ti = 0; ti < targets.length; ti++) {
    const json = targets[ti]!;
    const hit = match.get(ti);
    if (hit) {
      const node = live[hit.li]!;
      if (!hit.exact) $reconcileNode(node, json, liveOwn[hit.li]!, options, pending, wholly.has(ti));
      prev = node;
      continue;
    }
    const fresh = $parseSerializedNode(json as never);
    if (prev) prev.insertAfter(fresh);
    else {
      const first = parent.getFirstChild();
      if (first) first.insertBefore(fresh);
      else parent.append(fresh);
    }
    prev = fresh;
  }

  // Then remove what the target lacks, keeping the parent even if it empties: the target decides its shape.
  live.forEach((node, li) => {
    if (!paired.has(li)) node.remove(true);
  });
}

/** One identity-matched node: in-place props, its payload, then its children. */
function $reconcileNode(node: LexicalNode, json: SerializedNode, own: SerializedNode, options: ReconcileOptions, pending: PendingText, whole = false): void {
  const target = ownOf(json);
  const payload = $kindOfNode(node) === 'other' ? options.payloads?.[node.getType()] : undefined;
  if (payload) {
    if (stableStringify(pick(own, payload.keys)) !== stableStringify(pick(target, payload.keys))) payload.$write(node, json);
    const rest = (props: SerializedNode) => stableStringify(Object.fromEntries(Object.entries(props).filter(([key]) => !payload.keys.includes(key))));
    if (rest(own) !== rest(target)) payload.$writeProps(node, json);
  } else if (stableStringify(own) !== stableStringify(target)) {
    if ($isTextNode(node) && typeof own.text === 'string' && typeof json.text === 'string' && own.text !== json.text) {
      // The last changed run lands now with the other props; the runs before it land in later updates.
      let splices: Splice[];
      const steps = PROBE.unrelated === 'words' || PROBE.unrelated === 'gated' || PROBE.unrelated === 'strict' ? wordSplices(own.text, json.text) : null;
      if (steps && steps.length) {
        // PROBE (words): word by word, each exact run through a filler where the binding would keep or move a letter.
        // PROBE (gated): a text that is not the same text is replaced whole.
        const same = (PROBE.unrelated !== 'gated' && PROBE.unrelated !== 'strict') || sameText(own.text, json.text, steps);
        splices = inUpdates(own.text, same ? steps : [{ at: 0, remove: own.text.length, insert: json.text, exact: true }]);
      } else {
        splices = splicesOf(own.text, json.text);
        if (PROBE.unrelated === 'whole' && whole && longestKept(own.text.length, splices) < KEPT_RUN) {
          // PROBE (whole): no old character survives: the text becomes a filler that shares neither end, then the target's.
          const text = own.text;
          const filler = ['x', 'y', 'z'].find((c) => c !== text[0] && c !== text[text.length - 1])!;
          splices = [{ at: 0, remove: filler.length, insert: json.text }, { at: 0, remove: text.length, insert: filler }];
        }
      }
      const last = splices.pop()!;
      node.updateFromJSON({ ...json, text: applySplice(own.text, last) } as never);
      if (splices.length) pending.push({ key: node.getKey(), splices });
    } else {
      node.updateFromJSON(json as never);
    }
  }
  if ($isElementNode(node)) $reconcileChildren(node, childrenOf(json), options, pending);
}

/**
 * Reconciles the current tree onto `rootJson` (a serialized editor state's `root`), inside an editor update. Returns
 * the rest to run in later updates (see $ReconcileRest), or null when the tree is already the target's.
 */
export function $reconcileRoot(rootJson: SerializedNode, options: ReconcileOptions = {}): $ReconcileRest | null {
  const root = $getRoot();
  const own = $ownOfNode(root);
  if (stableStringify(own) !== stableStringify(ownOf(rootJson))) root.updateFromJSON(rootJson as never);
  const pending: PendingText = [];
  $reconcileChildren(root, childrenOf(rootJson), options, pending);
  if (!pending.length) return null;
  return () => {
    for (let k = pending.length - 1; k >= 0; k--) {
      const entry = pending[k]!;
      const node = $getNodeByKey(entry.key);
      const splice = entry.splices.pop()!;
      // A node gone since is left to the caller's verification.
      if ($isTextNode(node)) node.setTextContent(applySplice(node.getTextContent(), splice));
      if (!entry.splices.length || !$isTextNode(node)) pending.splice(k, 1);
    }
    return pending.length > 0;
  };
}
