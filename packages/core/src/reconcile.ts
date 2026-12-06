// The identity-preserving two-tier reconcile (A§14, A§17 step 4; SP12), re-derived on Lexical 0.48 from moss-collab's
// tree-markdown reconcile. Run inside an update of an editor bound to the live doc's mirror, it edits the existing
// tree into the target tree in place: a child whose whole subtree matches is untouched, a child whose identity
// matches is updated in place (text word by word in the same Yjs items), and only children the target
// lacks or adds are removed or created (an unchanged child moved across another is refused). The V1 binding then emits ops for what changed alone, so untouched items,
// the comment anchors on them and a peer's concurrent insert into them survive. The caller verifies the result.
import { $getNodeByKey, $getRoot, $isElementNode, $isTextNode, $parseSerializedNode, type ElementNode, type LexicalNode, type NodeKey } from 'lexical';
import { diffText, SERVER_CELL_BUDGET } from './text-diff.ts';

export type SerializedNode = Record<string, unknown>;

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

/** A replaced run of a text edit. An `exact` run is replaced whole: none of its characters may stay or move. */
interface Step extends Splice {
  exact?: boolean;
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
/** A text that keeps this share of the smaller text's word characters is the same text, edited; under it, another text. */
const SAME_TEXT = 0.25;

const UNSPACED = '\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Thai}\\p{sc=Lao}\\p{sc=Khmer}\\p{sc=Myanmar}';
/** A word: a run of letters, digits and marks; a character of a script written without spaces is a word of its own. */
const WORD_SOURCE = `[${UNSPACED}]|(?:(?![${UNSPACED}])[\\p{L}\\p{N}\\p{M}])+`;
const wordPattern = () => new RegExp(WORD_SOURCE, 'gu');
const HAS_WORD = /[\p{L}\p{N}\p{M}]/u;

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

/** Shared prefix plus suffix, in characters. */
function sharedEnds(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < limit && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < limit - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return prefix + suffix;
}

/** Shared prefix plus suffix over the longer length: how alike two texts are, in [0, 1]. */
function likeness(a: string, b: string): number {
  const max = Math.max(a.length, b.length);
  return max === 0 ? 1 : sharedEnds(a, b) / max;
}

/** A block's words for the test of unrelated blocks: each a key (a hash of the lower-cased word, and its length), sorted. */
interface Words {
  keys: Float64Array;
  chars: number;
}

/** Characters a word counts for at most: a key holds its length in its last eight bits. */
const KEY_LENGTH = 255;

function wordsOf(text: string): Words {
  const keys: number[] = [];
  let chars = 0;
  for (const [raw] of text.matchAll(wordPattern())) {
    const word = raw.toLowerCase();
    let hash = 0x811c9dc5;
    for (let k = 0; k < word.length; k++) hash = Math.imul(hash ^ word.charCodeAt(k), 16777619) >>> 0;
    const length = Math.min(word.length, KEY_LENGTH);
    keys.push(hash * 256 + length);
    chars += length;
  }
  return { keys: Float64Array.from(keys).sort(), chars };
}

/**
 * Whether two blocks share at least `enough` word characters, each word as often as both hold it. Two words with one
 * hash count as shared: that can only make a pair read as related, which keeps today's weight.
 */
function sharesWords(a: Float64Array, b: Float64Array, enough: number): boolean {
  let shared = 0;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i]!;
    const y = b[j]!;
    if (x === y) {
      shared += x % 256;
      if (shared >= enough) return true;
      i++;
      j++;
    } else if (x < y) i++;
    else j++;
  }
  return shared >= enough;
}

/**
 * Whether two blocks certainly share nothing: the words they share are under a third of the larger one's word
 * characters, and their shared start and end are under a third of the longer text. So a short line whose words all
 * reappear in a long paragraph shares nothing with it, and two empty texts are alike.
 */
function unrelated(a: () => Words, b: () => Words, textA: string, textB: string): boolean {
  const longer = Math.max(textA.length, textB.length);
  if (longer === 0 || sharedEnds(textA, textB) * 3 >= longer) return false;
  const wordsA = a();
  const wordsB = b();
  return Math.min(wordsA.chars, wordsB.chars) === 0 || !sharesWords(wordsA.keys, wordsB.keys, Math.max(wordsA.chars, wordsB.chars) / 3);
}

/** What a pair is worth: today's weight, in the second channel when the two blocks certainly share nothing, else in the first. */
type Worth = readonly [first: number, unrelated: number];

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
 * then the longest common subsequence of the middle while its table fits. Past the budget the middle aligns on
 * unique signatures.
 */
export function align(a: readonly string[], b: readonly string[]): Array<[number, number]> {
  const limit = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < limit && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < limit - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < prefix; i++) pairs.push([i, i]);
  const m = a.length - prefix - suffix;
  const n = b.length - prefix - suffix;
  if (m > 0 && n > 0) {
    if ((m + 1) * (n + 1) <= CHILD_CELL_BUDGET) {
      const score: Float64Array[] = Array.from({ length: m + 1 }, () => new Float64Array(n + 1));
      const gain = (i: number, j: number) => (a[prefix + i] === b[prefix + j] ? 1 : 0);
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

/**
 * The order-keeping pairs of equal signatures whose worths sum heaviest, the sums compared channel by channel: every
 * pair but those of blocks that certainly share nothing first, then those. The table and the walk back are `align`'s
 * weighed form, with two channels in place of one number; with every worth in one channel it is that form.
 */
function alignByWorth(a: readonly string[], b: readonly string[], worth: (i: number, j: number) => Worth): Array<[number, number]> {
  const m = a.length;
  const n = b.length;
  const width = n + 1;
  const score = [new Float64Array((m + 1) * width), new Float64Array((m + 1) * width)];
  const gains = [new Float64Array(m * n), new Float64Array(m * n)];
  /** Table cell `p`, plus the gain of cell `g` of `gains` (none when negative), against table cell `q`. */
  const compare = (p: number, g: number, q: number): number => {
    for (let c = 0; c < 2; c++) {
      const left = score[c]![p]! + (g < 0 ? 0 : gains[c]![g]!);
      const right = score[c]![q]!;
      if (left !== right) return left > right ? 1 : -1;
    }
    return 0;
  };
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      const at = i * width + j;
      let best = compare(at + width, -1, at + 1) >= 0 ? at + width : at + 1;
      let gain = -1;
      if (a[i] === b[j]) {
        const w = worth(i, j);
        gains[0]![i * n + j] = w[0];
        gains[1]![i * n + j] = w[1];
        if (compare(at + width + 1, i * n + j, best) >= 0) {
          best = at + width + 1;
          gain = i * n + j;
        }
      }
      for (let c = 0; c < 2; c++) score[c]![at] = score[c]![best]! + (gain < 0 ? 0 : gains[c]![gain]!);
    }
  }
  const pairs: Array<[number, number]> = [];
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

/** The runs of code units that can stand for words in an alignment: none a space, a line end or a surrogate, which the text diff reads specially. */
const SYMBOL_RUNS: ReadonlyArray<readonly [from: number, to: number]> = [[0x100, 0x1fff], [0x200b, 0x2027], [0x202a, 0x2fff], [0x3001, 0xd7ff], [0xe000, 0xffff]];
const SYMBOL_COUNT = SYMBOL_RUNS.reduce((sum, [from, to]) => sum + to - from + 1, 0);

/** The code unit that stands for the word numbered `id` (under SYMBOL_COUNT). Computed, not tabled: a table is 1 MB of heap at rest. */
function symbolOf(id: number): number {
  let left = id;
  for (const [from, to] of SYMBOL_RUNS) {
    const size = to - from + 1;
    if (left < size) return from + left;
    left -= size;
  }
  return 0;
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
        if (id >= SYMBOL_COUNT) return null;
        ids.set(token.text, id);
      }
      codes.push(symbolOf(id));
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

/**
 * The letter edits of a word corrected into a like word, or null when it is another word: two thirds of the longer
 * one's letters survive, or one begins with the other (three letters or more).
 */
function correctedWord(a: string, b: string): Splice[] | null {
  const splices = splicesOf(a, b);
  const kept = a.length - splices.reduce((sum, splice) => sum + splice.remove, 0);
  const begins = Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a));
  return kept * 3 >= Math.max(a.length, b.length) * 2 || begins ? splices : null;
}

const isBlank = (code: number) => code === 32 || code === 9 || code === 10 || code === 13 || code === 0xa0;

/**
 * The changed runs of `current` to `target`, word by word. A word both texts hold in order stays, and so does the text
 * between two such words when it is the same on both sides. Between them, where both sides hold as many words, a
 * word corrected into a like word is edited by its letters; everything else that changed is a run replaced whole, so
 * no stray letter of a replaced word survives for a comment to sit on. Null when the words cannot be aligned.
 */
function wordSteps(current: string, target: string): Step[] | null {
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
  for (const step of steps) {
    if (!step.exact) continue;
    let lead = 0;
    while (lead < step.remove && lead < step.insert.length && current.charCodeAt(step.at + lead) === step.insert.charCodeAt(lead) && isBlank(step.insert.charCodeAt(lead))) lead++;
    let trail = 0;
    while (
      trail < step.remove - lead && trail < step.insert.length - lead
      && current.charCodeAt(step.at + step.remove - 1 - trail) === step.insert.charCodeAt(step.insert.length - 1 - trail)
      && isBlank(step.insert.charCodeAt(step.insert.length - 1 - trail))
    ) trail++;
    step.insert = step.insert.slice(lead, step.insert.length - trail);
    step.at += lead;
    step.remove -= lead + trail;
  }
  return steps.filter((step) => step.remove > 0 || step.insert !== '');
}

/** Whether `steps` keep SAME_TEXT or more of the word characters of the smaller of the two texts: the same text, edited. */
function sameText(current: string, target: string, steps: readonly Step[]): boolean {
  let all = 0;
  let removed = 0;
  let k = 0;
  for (const word of tokensOf(current)) {
    all += word.end - word.at;
    while (k < steps.length && steps[k]!.at + steps[k]!.remove <= word.at) k++;
    for (let s = k; s < steps.length && steps[s]!.at < word.end; s++) {
      removed += Math.max(0, Math.min(word.end, steps[s]!.at + steps[s]!.remove) - Math.max(word.at, steps[s]!.at));
    }
  }
  const other = tokensOf(target).reduce((sum, word) => sum + word.end - word.at, 0);
  return all - removed >= SAME_TEXT * Math.min(all, other);
}

/** What the V1 binding writes for one update that turns `before` into `after`: one splice between their shared ends. */
function bindingSplice(before: string, after: string): Splice {
  let left = 0;
  while (left < before.length && left < after.length && before[left] === after[left]) left++;
  let right = 0;
  while (right + left < before.length && right + left < after.length && before[before.length - right - 1] === after[after.length - right - 1]) right++;
  return { at: left, remove: before.length - left - right, insert: after.slice(left, after.length - right) };
}

const FILLERS = ['0', '1', '2', '3', '4', '5', '6'];

/**
 * The edit of a text node from `current` to `target`, as the splices to apply one an update, the last of the list
 * first. Text that is the same text, edited, is edited word by word (wordSteps); a text replaced by another has every
 * character replaced, so nothing of it survives. An exact run the binding would write differently (it keeps a shared
 * first or last character, or moves a run among equal characters) goes through a one-character filler that shares
 * nothing with what is around it: the run becomes the filler in one update and the filler becomes the new text in
 * the next, both inside the one server write.
 */
function textUpdates(current: string, target: string): Splice[] {
  let steps = wordSteps(current, target);
  // More distinct words than the alignment has symbols: letter by letter, as the text diff reads them.
  if (!steps || steps.length === 0) return splicesOf(current, target);
  if (!sameText(current, target, steps)) steps = [{ at: 0, remove: current.length, insert: target, exact: true }];
  // Steps to the right are applied first, so each step sees the text before it unchanged.
  const applied: Splice[][] = [];
  let text = current;
  for (let k = steps.length - 1; k >= 0; k--) {
    const step = steps[k]!;
    const removed = text.slice(step.at, step.at + step.remove);
    const next = applySplice(text, step);
    const written = bindingSplice(text, next);
    if (step.exact && (HAS_WORD.test(removed) || HAS_WORD.test(step.insert)) && (written.at !== step.at || written.remove !== step.remove)) {
      const around = [text[step.at - 1], text[step.at + step.remove], removed[0], removed[removed.length - 1], step.insert[0], step.insert[step.insert.length - 1]];
      const filler = FILLERS.find((c) => !around.includes(c))!;
      applied.push([{ at: step.at, remove: step.remove, insert: filler }, { at: step.at, remove: filler.length, insert: step.insert }]);
    } else {
      applied.push([{ at: step.at, remove: step.remove, insert: step.insert }]);
    }
    text = next;
  }
  const out: Splice[] = [];
  for (let k = applied.length - 1; k >= 0; k--) for (let s = applied[k]!.length - 1; s >= 0; s--) out.push(applied[k]![s]!);
  return out;
}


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
  // pairs whose text is most alike so an edited block keeps its own items. Pairs of blocks that certainly share nothing
  // count only after every other pair, so no number of them outweighs a block paired with its own edited text.
  const liveOwn = live.map($ownOfNode);
  const liveId = live.map((node, i) => identityOf(liveOwn[i]!, $kindOfNode(node), options));
  const targetId = targets.map((json) => identityOf(ownOf(json), kindOf(json), options));
  const liveText = live.map((node, i) => payloadTextOf(liveOwn[i]!, options) ?? node.getTextContent());
  const textOfTarget = (json: SerializedNode): string =>
    payloadTextOf(json, options) ?? (typeof json.text === 'string' ? json.text : childrenOf(json).map(textOfTarget).join(''));
  const leavesOf = (json: SerializedNode): string => (typeof json.text === 'string' ? json.text : childrenOf(json).map(leavesOf).join('\n'));
  const $leavesOfNode = (node: LexicalNode): string =>
    ($isTextNode(node) ? node.getTextContent() : $isElementNode(node) ? node.getChildren().map($leavesOfNode).join('\n') : '');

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
      const idsL = gapL.map((k) => liveId[k]!);
      const idsT = gapT.map((k) => targetId[k]!);
      let pairs: Array<[number, number]>;
      if (idsL.length * idsT.length <= WEIGHED_CELL_BUDGET) {
        const gapText = gapT.map((k) => textOfTarget(targets[k]!));
        // The test of one block reads both sides alike (text leaves, one a line); today's weight reads them as today.
        const leavesL = gapL.map((k) => payloadTextOf(liveOwn[k]!, options) ?? $leavesOfNode(live[k]!));
        const leavesT = gapT.map((k) => payloadTextOf(targets[k]!, options) ?? leavesOf(targets[k]!));
        const wordsL: Array<Words | undefined> = [];
        const wordsT: Array<Words | undefined> = [];
        pairs = alignByWorth(idsL, idsT, (i, j) => {
          const today = 1 + likeness(liveText[gapL[i]!]!, gapText[j]!);
          const apart = unrelated(() => (wordsL[i] ??= wordsOf(leavesL[i]!)), () => (wordsT[j] ??= wordsOf(leavesT[j]!)), leavesL[i]!, leavesT[j]!);
          return apart ? [0, today] : [today, 0];
        });
      } else {
        pairs = align(idsL, idsT);
      }
      for (const [gl, gt] of pairs) {
        match.set(gapT[gt]!, { li: gapL[gl]!, exact: false });
        paired.add(gapL[gl]!);
      }
    }
    if (li < live.length && ti < targets.length) {
      match.set(ti, { li, exact: true });
      paired.add(li);
    }
    prevL = li;
    prevT = ti;
  }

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
      if (!hit.exact) $reconcileNode(node, json, liveOwn[hit.li]!, options, pending);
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
function $reconcileNode(node: LexicalNode, json: SerializedNode, own: SerializedNode, options: ReconcileOptions, pending: PendingText): void {
  const target = ownOf(json);
  const payload = $kindOfNode(node) === 'other' ? options.payloads?.[node.getType()] : undefined;
  if (payload) {
    if (stableStringify(pick(own, payload.keys)) !== stableStringify(pick(target, payload.keys))) payload.$write(node, json);
    const rest = (props: SerializedNode) => stableStringify(Object.fromEntries(Object.entries(props).filter(([key]) => !payload.keys.includes(key))));
    if (rest(own) !== rest(target)) payload.$writeProps(node, json);
  } else if (stableStringify(own) !== stableStringify(target)) {
    if ($isTextNode(node) && typeof own.text === 'string' && typeof json.text === 'string' && own.text !== json.text) {
      // The first update lands now with the other props; the others land in later updates.
      const splices = textUpdates(own.text, json.text);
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
