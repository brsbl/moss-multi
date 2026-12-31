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
  constructor(message = 'an unchanged block moved past another; a move cannot keep its identity') {
    super(message);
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
  /**
   * A moved unchanged subtree is removed and created anew where it now is instead of refused (CrossingMove): its
   * items are new, so anchors on it orphan and an insert into its old items is lost.
   */
  moves?: boolean;
  /** With `moves`: called once a move is found, before anything is written, so the caller can keep the note first. */
  onMove?: () => void;
  /**
   * With `moves`: a table row moved past another (with its photo, or keeping cells of a row made elsewhere) is made anew
   * where it now is, as a moved block is, instead of refused. For a push whose merge is clean: no peer's change to it is
   * folded into the target, so the row the file holds is the whole row.
   */
  rowMoves?: boolean;
  /** Set by $reconcileRoot: the rows each table pass removed and made, by what their cells hold, to find one moved between tables. */
  rows?: { gone: Set<string>; made: Set<string> };
  /** Set by $reconcileRoot: the picture files found once in the note before the edit and once after it. */
  singleFiles?: ReadonlySet<string>;
  /** Set while reconciling a table's rows: how its columns pair, target cell index to live cell index. */
  columns?: { live: number; target: number; map: ReadonlyMap<number, number> };
  /** Files the note holds copies of whose number the edit changes (unsureCopies), and how many pictures hold each file. */
  files?: Files;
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
  // A table's widths (a Sheet's, from its file, docs/design/sheet-page.md, or a viewer's own) do not make it a different table.
  table: ['colWidths'],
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
const JOINS_WORD = new RegExp(`^(?![${UNSPACED}])[\\p{L}\\p{N}\\p{M}]$`, 'u');
/** Whether one character (a code point) joins its neighbours into a word, as the word tokenizer reads it. */
export const joinsWord = (char: string): boolean => JOINS_WORD.test(char);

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

/** Shared prefix plus suffix over the longer length: how alike two texts are, in [0, 1]. */
/** How alike two texts are, 0 to 1: the share of the longer one their common start and end cover. */
export function likeness(a: string, b: string): number {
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

const fold = (word: string) => word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const sorted = (word: string) => [...word.toLowerCase()].sort().join('');

/**
 * The letter edits of a word corrected into a like word, or null when it is another word: it gained or lost an
 * ending (the shorter has three letters or more), holds the same letters in another order, differs only by accents
 * or case, or keeps four fifths of the longer one's letters. A word spelled alike ("Kim", "Tim") is another word.
 */
function correctedWord(a: string, b: string): Splice[] | null {
  const splices = splicesOf(a, b);
  const kept = a.length - splices.reduce((sum, splice) => sum + splice.remove, 0);
  const begins = Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a));
  const reordered = a.length >= 3 && a.length === b.length && sorted(a) === sorted(b);
  return begins || reordered || fold(a) === fold(b) || kept * 5 >= Math.max(a.length, b.length) * 4 ? splices : null;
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

/** A picture's props an agent's edit may change in place (comments.md §15): its source and its alt text. */
const PICTURE_FIELDS = ['src', 'altText'] as const;

/**
 * The one picture in a gap that an edit renamed: the gap's only unpaired picture on each side, alike in every other
 * prop and in its source or its alt text, in the same place: its neighbours on each side (or the parent's edge, as in
 * a table cell) are the same on both sides. It is the same picture, so it is updated in place and its comments stay on
 * it. Anything less clear is left unpaired, replaced as before: a comment never moves to another picture.
 */
function renamedPicture(
  gapL: readonly number[], gapT: readonly number[], liveOwn: readonly SerializedNode[], targets: readonly SerializedNode[],
  paired: ReadonlySet<number>, match: ReadonlyMap<number, { li: number }>, pairs: ReadonlyArray<[number, number]>,
  end: readonly [number, number], files: Files | undefined,
): [number, number] | null {
  const lone = gapL.filter((k) => !paired.has(k) && liveOwn[k]!.type === 'image');
  const wanted = gapT.filter((k) => !match.has(k) && targets[k]!.type === 'image');
  if (lone.length !== 1 || wanted.length !== 1) return null;
  const li = lone[0]!;
  const ti = wanted[0]!;
  const from = liveOwn[li]!;
  const to = ownOf(targets[ti]!);
  const rest = (own: SerializedNode) => {
    const copy = { ...own };
    for (const key of PICTURE_FIELDS) delete copy[key];
    return stableStringify(copy);
  };
  if (rest(from) !== rest(to) || !PICTURE_FIELDS.some((key) => from[key] === to[key])) return null;
  // A new file that the note held before, or an old one it still holds: that file's picture is elsewhere, not this one.
  if (from.src !== to.src && ((files?.live.get(String(to.src)) ?? 0) > 0 || (files?.target.get(String(from.src)) ?? 0) > 0)) return null;
  if (pairs.some(([l, t]) => (l < li) !== (t < ti))) return null;
  // Its neighbours: both the parent's start or end, the pair that closes the gap, or a pair made before it.
  const together = (l: number, t: number) =>
    (l === -1 && t === -1) || (l === liveOwn.length && t === targets.length) || (l === end[0] && t === end[1]) ||
    match.get(t)?.li === l || pairs.some(([a, b]) => a === l && b === t);
  if (!together(li - 1, ti - 1) || !together(li + 1, ti + 1)) return null;
  return [li, ti];
}

/** Writes a renamed picture's source and alt text to the same node (ImageNode's setters; it has no updateFromJSON). */
function $writePicture(node: LexicalNode, own: SerializedNode, target: SerializedNode): boolean {
  const picture = node as LexicalNode & { setSrc?: (src: string) => void; setAltText?: (alt: string) => void };
  if (node.getType() !== 'image' || !picture.setSrc || !picture.setAltText) return false;
  if (typeof target.src === 'string' && own.src !== target.src) picture.setSrc(target.src);
  if (typeof target.altText === 'string' && own.altText !== target.altText) picture.setAltText(target.altText);
  return true;
}

/** The note's pictures by file, before the edit and after it, counted once over each whole tree. */
interface Files {
  live: ReadonlyMap<string, number>;
  target: ReadonlyMap<string, number>;
  /** Files the note holds copies of, on either side, whose number the edit changes. */
  doubt: ReadonlySet<string>;
}

/**
 * The children holding a picture whose file the note holds copies of, in a number the edit changes (comments.md §15):
 * which copy went, or which is new, cannot be told. Such a picture stands for itself only, on both sides, so none of
 * those copies is kept in place and their comments detach, named by their picture, rather than land on another copy.
 * A child holding one, a row or a paragraph, is matched by what else it holds, never whole, so its words keep their
 * items while its picture is replaced.
 */
function unsureCopies(
  liveOwn: readonly SerializedNode[], liveFull: readonly string[], targetOwn: readonly SerializedNode[], targetFull: readonly string[],
  doubt: ReadonlySet<string> | undefined,
): { live: string[]; target: string[] } {
  if (!doubt?.size) return { live: [...liveFull], target: [...targetFull] };
  const marks = [...doubt].map((src) => `"src":${JSON.stringify(src)}`);
  const mark = (side: 'live' | 'target', own: SerializedNode, full: string, k: number) => {
    if (own.type === 'image') return typeof own.src === 'string' && doubt.has(own.src) ? `\u0000unsure-${side}-${k}` : full;
    return full.includes('"type":"image"') && marks.some((m) => full.includes(m)) ? `\u0000doubt-${side}-${k}` : full;
  };
  return {
    live: liveFull.map((full, k) => mark('live', liveOwn[k]!, full, k)),
    target: targetFull.map((full, k) => mark('target', targetOwn[k]!, full, k)),
  };
}

/** The files of the pictures under `json` (itself included) that are in `single`, or all of them. */
function filesUnder(json: SerializedNode, single?: ReadonlySet<string>, out: string[] = []): string[] {
  if (json.type === 'image' && typeof json.src === 'string' && (!single || single.has(json.src))) out.push(json.src);
  for (const child of childrenOf(json)) filesUnder(child, single, out);
  return out;
}

/** The files of the pictures under a live node (itself included) that are in `single`, or all of them. */
function $filesUnder(node: LexicalNode, single?: ReadonlySet<string>, out: string[] = []): string[] {
  if (node.getType() === 'image') {
    const src = $ownOfNode(node).src;
    if (typeof src === 'string' && (!single || single.has(src))) out.push(src);
  }
  if ($isElementNode(node)) for (const child of node.getChildren()) $filesUnder(child, single, out);
  return out;
}

/** Counts pictures by file over the live tree and the target, and the files in doubt (unsureCopies). */
function filesOf(root: ElementNode, rootJson: SerializedNode): Files {
  const count = (counts: Map<string, number>, own: SerializedNode) => {
    if (own.type === 'image' && typeof own.src === 'string') counts.set(own.src, (counts.get(own.src) ?? 0) + 1);
  };
  const live = new Map<string, number>();
  const walkLive = (node: LexicalNode): void => {
    if (node.getType() === 'image') count(live, $ownOfNode(node));
    if ($isElementNode(node)) for (const child of node.getChildren()) walkLive(child);
  };
  walkLive(root);
  const target = new Map<string, number>();
  const walkTarget = (json: SerializedNode): void => {
    count(target, json);
    for (const child of childrenOf(json)) walkTarget(child);
  };
  walkTarget(rootJson);
  const doubt = new Set<string>();
  for (const src of new Set([...live.keys(), ...target.keys()])) {
    const a = live.get(src) ?? 0;
    const b = target.get(src) ?? 0;
    if (a !== b && Math.max(a, b) > 1) doubt.add(src);
  }
  return { live, target, doubt };
}

/**
 * The children in one gap that are the same by their pictures' files (comments.md §15): a file found once in the note
 * before the edit and once after it names one picture, whatever changed around it or in its alt text, and so does the
 * table row holding it (docs/design/sheet-page.md): a row is known by its pictures. Paired first, in order, before any
 * rule about place or text, so a row added, removed or captioned beside it never takes its place. A picture's other
 * props must match, as a rename's do. A picture pair that would keep a block on its far side from pairing with its own
 * (a caption the picture moved past) is left out: the picture is made again (added to `anew`, so nothing else pairs it
 * either), and its comments follow its file (AnchorEngine), while the block keeps its items and what is typed in it.
 */
function sameFiles(
  gapL: readonly number[], gapT: readonly number[], live: readonly LexicalNode[], liveOwn: readonly SerializedNode[],
  targets: readonly SerializedNode[], single: ReadonlySet<string> | undefined, isUnsure: (side: 'live' | 'target', k: number) => boolean,
  liveId: readonly string[], targetId: readonly string[], anew: Set<number>,
): [number, number][] {
  if (!single?.size) return [];
  const crosses = (li: number, ti: number) => {
    const before = new Set(gapL.filter((k) => k < li).map((k) => liveId[k]!));
    const after = new Set(gapL.filter((k) => k > li).map((k) => liveId[k]!));
    return gapT.some((k) => (k > ti && before.has(targetId[k]!)) || (k < ti && after.has(targetId[k]!)));
  };
  const rest = (own: SerializedNode) => {
    const copy = { ...own };
    for (const key of PICTURE_FIELDS) delete copy[key];
    return stableStringify(copy);
  };
  const byFile = new Map<string, number>();
  const holds = (own: SerializedNode) => own.type === 'image' || own.type === 'tablerow';
  for (const k of gapL) {
    if (isUnsure('live', k) || !holds(liveOwn[k]!)) continue;
    for (const file of $filesUnder(live[k]!, single)) byFile.set(file, k);
  }
  if (!byFile.size) return [];
  const out: [number, number][] = [];
  let last = -1;
  for (const k of gapT) {
    const to = ownOf(targets[k]!);
    if (isUnsure('target', k) || !holds(to)) continue;
    let li: number | undefined;
    for (const file of filesUnder(targets[k]!, single)) {
      const at = byFile.get(file);
      if (at === undefined || at <= last || (li !== undefined && at >= li)) continue;
      const own = liveOwn[at]!;
      if (own.type !== to.type || (to.type === 'image' && rest(own) !== rest(to))) continue;
      li = at;
    }
    if (li === undefined) continue;
    if (to.type === 'image' && crosses(li, k)) {
      anew.add(li);
      continue;
    }
    out.push([li, k]);
    last = li;
  }
  return out;
}

function $reconcileChildren(parent: ElementNode, targets: SerializedNode[], options: ReconcileOptions, pending: PendingText): void {
  const live = parent.getChildren();

  // Tier 1: children whose whole subtree already matches stay untouched; copies of a picture that cannot be told
  // apart stand for themselves only (unsureCopies).
  const liveOwn = live.map($ownOfNode);
  const unsure = unsureCopies(liveOwn, live.map($fullOfNode), targets.map(ownOf), targets.map(fullOf), options.files?.doubt);
  // A picture whose file the note holds once on each side is paired by its file (sameFiles), not here, so that one
  // moved past an edited block is made anew rather than keep that block from keeping its own items.
  const single = (own: SerializedNode) => own.type === 'image' && typeof own.src === 'string' && !!options.singleFiles?.has(own.src);
  // A table's empty rows are all alike: none anchors the others, they pair by place (Tier 2).
  const isTable = parent.getType() === 'table';
  const liveFull = unsure.live.map((full, k) => (single(liveOwn[k]!) ? `\u0000single-live-${k}` : isTable && $isEmptyRow(live[k]!) ? `\u0000empty-row-live-${k}` : full));
  const targetFull = unsure.target.map((full, k) => (single(ownOf(targets[k]!)) ? `\u0000single-target-${k}` : isTable && isEmptyRow(targets[k]!) ? `\u0000empty-row-target-${k}` : full));
  const isUnsure = (full: string) => full.startsWith('\u0000unsure-');
  const rowColumns = parent.getType() === 'tablerow' ? options.columns : undefined;
  if (rowColumns && rowColumns.live === live.length && rowColumns.target === targets.length) {
    // A row's cells follow the table's columns, as its first row's cells pair: a column added or removed takes its
    // cell in every row, and no cell, empty ones too, slides into the next column.
    const match = new Map<number, { li: number; exact: boolean }>();
    const paired = new Set<number>();
    for (const [ti, li] of rowColumns.map) {
      match.set(ti, { li, exact: liveFull[li] === targetFull[ti] });
      paired.add(li);
    }
    $placeChildren(parent, live, liveOwn, targets, match, paired, { ...options, columns: undefined }, pending);
    return;
  }
  const exact = align(liveFull, targetFull);
  if (crossesExact(liveFull, targetFull, exact)) {
    if (!options.moves) throw new CrossingMove();
    options.onMove?.();
  }

  // Tier 2: in each gap between exact matches, children with the same identity reconcile in place, preferring the
  // pairs whose text is most alike so an edited block keeps its own items.
  // A block that moves (its whole subtree is on both sides, but out of order) is made anew where it now is, and pairs
  // with nothing in the gaps: paired with a neighbour by likeness, a comment on its words would go to the other block.
  const crossing = { live: new Set<number>(), target: new Set<number>() };
  if (options.moves) {
    const exactL = new Set(exact.map(([li]) => li));
    const exactT = new Set(exact.map(([, ti]) => ti));
    const leftT = new Set(targetFull.filter((_, ti) => !exactT.has(ti)));
    const leftL = new Set(liveFull.filter((_, li) => !exactL.has(li)));
    liveFull.forEach((full, li) => void (!exactL.has(li) && leftT.has(full) && crossing.live.add(li)));
    targetFull.forEach((full, ti) => void (!exactT.has(ti) && leftL.has(full) && crossing.target.add(ti)));
  }
  const liveId = live.map((node, i) => (crossing.live.has(i) ? `\u0000crossing-live-${i}` : isUnsure(liveFull[i]!) ? liveFull[i]! : identityOf(liveOwn[i]!, $kindOfNode(node), options)));
  const targetId = targets.map((json, i) => (crossing.target.has(i) ? `\u0000crossing-target-${i}` : isUnsure(targetFull[i]!) ? targetFull[i]! : identityOf(ownOf(json), kindOf(json), options)));
  // A table row is known by its pictures first (sameFiles, held below), then by its unchanged cells, then by its place
  // between matched rows: one that lost or changed its picture is still the same row, its cells changed in place.
  const cellsOf = (fulls: readonly string[]) => {
    const counts = new Map<string, number>();
    for (const full of fulls) counts.set(full, (counts.get(full) ?? 0) + 1);
    return counts;
  };
  const liveRowCells = live.map((node) => (node.getType() === 'tablerow' && $isElementNode(node) ? node.getChildren().map($fullOfNode) : null));
  const liveRowSummaries = live.map((node) => (node.getType() === 'tablerow' && $isElementNode(node) ? node.getChildren().map((cell) => $cellSummary(cell)) : null));
  const liveCells = liveRowCells.map((cells) => cells && cellsOf(cells));
  // Each target row's cells, serialized and summed up once.
  const targetRowCells = targets.map((json) => (json.type === 'tablerow' ? childrenOf(json).map(fullOf) : null));
  const targetRowSummaries = targets.map((json) => (json.type === 'tablerow' ? childrenOf(json).map((cell) => cellSummary(cell)) : null));
  // Under the table's columns, as its first rows pair, when the rows hold as many cells as they do.
  const columnsOf = parent.getType() === 'table' ? tableColumns(live, targets) : undefined;
  const columnsInPlace = !columnsOf || (columnsOf.live === columnsOf.target && columnsOf.map.size === columnsOf.target && [...columnsOf.map].every(([t, l]) => t === l));
  // `strong`: only what tells rows apart, the empty cells they hold aside.
  const sharedMemo = new Map<number, number>();
  const sharedCells = (li: number, ti: number, strong = false): number => {
    const key = (li * targets.length + ti) * 2 + (strong ? 1 : 0);
    const known = sharedMemo.get(key);
    if (known !== undefined) return known;
    const score = countShared(li, ti, strong);
    sharedMemo.set(key, score);
    return score;
  };
  const countShared = (li: number, ti: number, strong: boolean): number => {
    const own = liveCells[li];
    const to = targetRowCells[ti];
    if (!own || !to) return 0;
    const cells = liveRowCells[li]!;
    const summaries = targetRowSummaries[ti]!;
    if (columnsOf && cells.length === columnsOf.live && to.length === columnsOf.target) {
      let score = 0;
      for (const [t, l] of columnsOf.map) {
        const alike = cellLikeness(liveRowSummaries[li]![l]!, summaries[t]!, cells[l] === to[t]);
        if (!strong || alike >= 1) score += alike;
      }
      return score;
    }
    const left = new Map(own);
    let shared = 0;
    to.forEach((full, t) => {
      const n = left.get(full) ?? 0;
      if (n > 0) {
        const alike = cellLikeness(summaries[t]!, summaries[t]!, true);
        if (!strong || alike >= 1) shared += alike;
        left.set(full, n - 1);
      }
    });
    return shared;
  };
  // Another row between the same paired neighbours that shares as much with the same row: which is meant no file can
  // say. Sharing nothing, neither is the row the push holds there (that one is new, the others went); sharing
  // something, and one of them holding something, the push is refused rather than guessed. Returns the pairs dropped.
  const holds = (li: number) => liveRowSummaries[li]?.some((cell) => cell.picture || cell.text.trim() !== '') ?? false;
  const guessedRows = (pairs: readonly [number, number][], from: [number, number], to: [number, number]): [number, number][] => {
    const dropped: [number, number][] = [];
    pairs.forEach(([l, t], k) => {
      if (!liveCells[l] || targets[t]!.type !== 'tablerow') return;
      const [pl, pt] = k > 0 ? pairs[k - 1]! : from;
      const [nl, nt] = k + 1 < pairs.length ? pairs[k + 1]! : to;
      const shared = sharedCells(l, t);
      const strong = sharedCells(l, t, true);
      // As alike: sharing as much, or as much of what tells rows apart when that is something.
      const asAlike = (a: number, b: number) => sharedCells(a, b) >= shared - 1e-9 || (strong > 0 && sharedCells(a, b, true) >= strong - 1e-9);
      let alike = false;
      for (let o = pl + 1; o < nl; o++) {
        if (o !== l && !paired.has(o) && liveCells[o] && asAlike(o, t) && (holds(l) || holds(o))) alike = true;
      }
      // A copy of the same row is no other choice: either way the note is the same.
      const copyOf = (o: number) => targetRowCells[o]!.join('\u0000') === targetRowCells[t]!.join('\u0000');
      for (let o = pt + 1; o < nt; o++) {
        if (o !== t && !match.has(o) && targets[o]!.type === 'tablerow' && !copyOf(o) && asAlike(l, o) && holds(l)) alike = true;
      }
      if (!alike) return;
      if (shared > 0) throw new CrossingMove(AMBIGUOUS_ROWS);
      dropped.push([l, t]);
    });
    return dropped;
  };
  const liveText = live.map((node, i) => payloadTextOf(liveOwn[i]!, options) ?? node.getTextContent());
  const textOfTarget = (json: SerializedNode): string =>
    payloadTextOf(json, options) ?? (typeof json.text === 'string' ? json.text : childrenOf(json).map(textOfTarget).join(''));

  // A picture found by its file is held like an exact match, though its alt text may change: the gaps fall around it.
  const held: [number, number, boolean][] = [];
  const anew = new Set<number>();
  {
    let fromL = -1;
    let fromT = -1;
    for (const [li, ti] of [...exact, [live.length, targets.length] as [number, number]]) {
      const gapL: number[] = [];
      for (let k = fromL + 1; k < li; k++) gapL.push(k);
      const gapT: number[] = [];
      for (let k = fromT + 1; k < ti; k++) gapT.push(k);
      const unsureAt = (side: 'live' | 'target', k: number) => isUnsure((side === 'live' ? liveFull : targetFull)[k]!);
      for (const [l, t] of sameFiles(gapL, gapT, live, liveOwn, targets, options.singleFiles, unsureAt, liveId, targetId, anew)) held.push([l, t, false]);
      if (li < live.length) held.push([li, ti, true]);
      fromL = li;
      fromT = ti;
    }
  }

  const match = new Map<number, { li: number; exact: boolean }>();
  const paired = new Set<number>();
  let prevL = -1;
  let prevT = -1;
  for (const [li, ti, isExact] of [...held, [live.length, targets.length, true] as [number, number, boolean]]) {
    const gapL: number[] = [];
    for (let k = prevL + 1; k < li; k++) gapL.push(k);
    const gapT: number[] = [];
    for (let k = prevT + 1; k < ti; k++) gapT.push(k);
    if (gapL.length && gapT.length) {
      const gapText = gapT.map((k) => textOfTarget(targets[k]!));
      // A row by the cells it kept, then by place; other children by their text.
      const weight = (i: number, j: number) => (liveCells[gapL[i]!] && targets[gapT[j]!]!.type === 'tablerow'
        ? 1 + sharedCells(gapL[i]!, gapT[j]!) + 0.1 * likeness(liveText[gapL[i]!]!, gapText[j]!)
        : 1 + likeness(liveText[gapL[i]!]!, gapText[j]!));
      const pairs: [number, number][] = [];
      // A picture sameFiles made anew pairs with nothing here either.
      const ids = gapL.map((k) => (anew.has(k) ? `\u0000anew-${k}` : liveId[k]!));
      for (const [gl, gt] of align(ids, gapT.map((k) => targetId[k]!), weight)) {
        match.set(gapT[gt]!, { li: gapL[gl]!, exact: false });
        paired.add(gapL[gl]!);
        pairs.push([gapL[gl]!, gapT[gt]!]);
      }
      if (parent.getType() === 'table') {
        for (const [l, t] of guessedRows(pairs, [prevL, prevT], [li, ti])) {
          match.delete(t);
          paired.delete(l);
          pairs.splice(pairs.findIndex(([pl, pt]) => pl === l && pt === t), 1);
        }
      }
      const picture = renamedPicture(
        gapL.filter((k) => !isUnsure(liveFull[k]!) && !anew.has(k)), gapT.filter((k) => !isUnsure(targetFull[k]!)), liveOwn, targets, paired, match, pairs, [li, ti],
        options.files,
      );
      if (picture) {
        match.set(picture[1], { li: picture[0], exact: false });
        paired.add(picture[0]);
      }
    }
    if (li < live.length && ti < targets.length) {
      // A row of the same text still has its cells placed under the columns when they moved.
      match.set(ti, { li, exact: isExact && columnsInPlace });
      paired.add(li);
    }
    prevL = li;
    prevT = ti;
  }

  // Within a gap too: a live subtree left unpaired that equals a target subtree left unmatched would be recreated.
  const created = new Set(targetFull.filter((_, ti) => !match.has(ti)));
  if (created.size && liveFull.some((full, li) => !paired.has(li) && created.has(full))) {
    if (!options.moves) throw new CrossingMove();
    options.onMove?.();
  }
  // A table row the push moved and edited: a row left unpaired, or paired by place with one that kept none of its filled
  // cells, that keeps a cell with something in it of a row created elsewhere would be recreated without what others
  // typed in it.
  if (parent.getType() === 'table') {
    const filled = (cells: readonly string[]) => new Set(cells.filter((full) => /"type":"image"|"text":"[^"]/.test(full)));
    const pairedTo = new Map([...match].map(([ti, m]) => [m.li, ti]));
    const kept = live.map((node, li) => {
      if (!$isElementNode(node)) return null;
      const own = filled(node.getChildren().map($fullOfNode));
      const ti = pairedTo.get(li);
      if (ti === undefined) return own;
      const theirs = filled(childrenOf(targets[ti]!).map(fullOf));
      return [...own].some((full) => theirs.has(full)) ? null : own;
    });
    const single = options.singleFiles ?? new Set<string>();
    const rowOfFile = new Map<string, number>();
    live.forEach((node, li) => {
      for (const file of $filesUnder(node, single)) rowOfFile.set(file, li);
    });
    const keptCells = new Set(kept.flatMap((own) => (own ? [...own] : [])));
    // The live rows holding each cell in its column, so a row is compared only with the rows it shares a cell with.
    const byColumn = new Map<string, number[]>();
    if (columnsOf) {
      liveRowCells.forEach((own, li) => {
        if (!own || own.length !== columnsOf.live) return;
        own.forEach((full, l) => {
          const key = `${l}\u0000${full}`;
          const rows = byColumn.get(key);
          if (rows) rows.push(li);
          else byColumn.set(key, [li]);
        });
      });
    }
    const same = (li: number, ti: number) => {
      const own = liveRowCells[li];
      const cells = targetRowCells[ti];
      if (!columnsOf || !own || !cells || own.length !== columnsOf.live || cells.length !== columnsOf.target) return -1;
      let n = 0;
      for (const [t, l] of columnsOf.map) if (own[l] === cells[t]) n++;
      return n;
    };
    const pairedWith = new Map([...match].map(([t, m]) => [m.li, t]));
    const moved = () => {
      if (!options.moves || !options.rowMoves) throw new CrossingMove();
      options.onMove?.();
    };
    let work = 0;
    targets.forEach((json, ti) => {
      if (json.type !== 'tablerow') return;
      // A photo that would end up in another row than its own: its row moved.
      const hit = match.get(ti);
      for (const file of filesUnder(json, single)) {
        const from = rowOfFile.get(file);
        if (from !== undefined && from !== hit?.li) moved();
      }
      if (hit) return;
      const to = targetRowCells[ti]!;
      if (to.some((full) => keptCells.has(full))) moved();
      // Or half its cells or more, empty ones too, are those of a row left unpaired, or paired with a row sharing fewer.
      if (columnsOf && to.length === columnsOf.target) {
        const counts = new Map<number, number>();
        for (const [t, l] of columnsOf.map) {
          const rows = byColumn.get(`${l}\u0000${to[t]}`) ?? [];
          work += rows.length;
          if (work > CHILD_CELL_BUDGET) throw new CrossingMove(TOO_MANY_ROWS);
          for (const li of rows) counts.set(li, (counts.get(li) ?? 0) + 1);
        }
        for (const [li, shared] of counts) {
          if (shared * 2 < to.length) continue;
          const t = pairedWith.get(li);
          if (t === undefined || same(li, t) < shared) moved();
        }
      }
    });
  }

  if (parent.getType() === 'table' && options.rows) {
    live.forEach((row, li) => void (!paired.has(li) && $holdsSomething(row) && options.rows!.gone.add($rowKey(row))));
    targets.forEach((row, ti) => void (!match.has(ti) && holdsSomething(row) && options.rows!.made.add(rowKey(row))));
  }
  const columns = columnsOf && match.get(0)?.li === 0 ? columnsOf : undefined;
  $placeChildren(parent, live, liveOwn, targets, match, paired, columns ? { ...options, columns } : options, pending);
}

/** What a row and its cells hold that the note's markdown does not write: kept when the row is made anew. */
const ROW_PROPS = ['height'];
const CELL_PROPS = ['backgroundColor', 'verticalAlign', 'width'];

/** A table row by what its cells hold, its own props aside. */
const rowKey = (row: SerializedNode) => childrenOf(row).map((cell) => childrenOf(cell).map(fullOf).join(',')).join('\u0001');
const $rowKey = (row: LexicalNode) => ($isElementNode(row) ? row.getChildren().map((cell) => ($isElementNode(cell) ? cell.getChildren().map($fullOfNode).join(',') : '')).join('\u0001') : '');
const holdsSomething = (row: SerializedNode) => row.type === 'tablerow' && /"type":"image"|"text":"[^"]/.test(fullOf(row));
const $holdsSomething = (row: LexicalNode) => row.getType() === 'tablerow' && /"type":"image"|"text":"[^"]/.test($fullOfNode(row));

/**
 * The target with each table row taking the height of the row it is, and its cells their colour, alignment and width,
 * where the file says nothing of them: when exactly one row of the note and one of the target hold the same cells,
 * so a row made anew where it moved, in its table or another, keeps them.
 */
function $withRowProps(root: ElementNode, rootJson: SerializedNode): SerializedNode {
  const live = new Map<string, LexicalNode[]>();
  const visit = (node: LexicalNode) => {
    if (node.getType() === 'tablerow') live.set($rowKey(node), [...(live.get($rowKey(node)) ?? []), node]);
    else if ($isElementNode(node)) node.getChildren().forEach(visit);
  };
  visit(root);
  const counts = new Map<string, number>();
  const count = (json: SerializedNode): void => (json.type === 'tablerow' ? void counts.set(rowKey(json), (counts.get(rowKey(json)) ?? 0) + 1) : childrenOf(json).forEach(count));
  count(rootJson);
  const keep = (to: SerializedNode, from: SerializedNode, props: readonly string[]) => {
    const out = { ...to };
    for (const prop of props) if ((out[prop] === undefined || out[prop] === null) && from[prop] !== undefined && from[prop] !== null) out[prop] = from[prop];
    return out;
  };
  const map = (json: SerializedNode): SerializedNode => {
    if (json.type !== 'tablerow') return Array.isArray(json.children) ? { ...json, children: childrenOf(json).map(map) } : json;
    const was = live.get(rowKey(json));
    if (was?.length !== 1 || counts.get(rowKey(json)) !== 1 || !$isElementNode(was[0]!)) return json;
    const cells = was[0].getChildren().map((cell) => cell.exportJSON() as unknown as SerializedNode);
    return { ...keep(json, was[0].exportJSON() as unknown as SerializedNode, ROW_PROPS), children: childrenOf(json).map((cell, k) => (cells[k] ? keep(cell, cells[k], CELL_PROPS) : cell)) };
  };
  return map(rootJson);
}

/**
 * How much a cell says its row is the same row: one kept with something in it 10, a photo for a photo or text much like
 * its text up to 5, an empty one kept a little, as empty cells tell rows apart by place only.
 */
export function cellLikeness(was: { text: string; picture: boolean }, now: { text: string; picture: boolean }, same: boolean): number {
  const empty = (cell: { text: string; picture: boolean }) => !cell.picture && cell.text.trim() === '';
  if (same) return empty(was) ? 0.1 : 10;
  if (was.picture && now.picture) return 5;
  if (was.picture || now.picture || empty(was) || empty(now)) return 0;
  return 5 * likeness(was.text, now.text);
}

const isEmptyRow = (json: SerializedNode): boolean => json.type === 'tablerow'
  && childrenOf(json).every((cell) => { const summary = cellSummary(cell); return !summary.picture && summary.text.trim() === ''; });

const $isEmptyRow = (node: LexicalNode): boolean => node.getType() === 'tablerow' && $isElementNode(node)
  && node.getChildren().every((cell) => { const summary = $cellSummary(cell); return !summary.picture && summary.text.trim() === ''; });

/** A cell's text without its pictures, and whether it holds one. */
export function cellSummary(json: SerializedNode, out = { text: '', picture: false }): { text: string; picture: boolean } {
  if (json.type === 'image') out.picture = true;
  else if (typeof json.text === 'string') out.text += json.text;
  for (const child of childrenOf(json)) cellSummary(child, out);
  return out;
}

function $cellSummary(node: LexicalNode, out = { text: '', picture: false }): { text: string; picture: boolean } {
  if (node.getType() === 'image') out.picture = true;
  else if ($isTextNode(node)) out.text += node.getTextContent();
  if ($isElementNode(node)) for (const child of node.getChildren()) $cellSummary(child, out);
  return out;
}

/** A table cell as column pairing reads it. */
export interface CellInfo {
  full: string;
  text: string;
  picture: boolean;
  files: readonly string[];
}

export interface ColumnPairing {
  live: number;
  target: number;
  /** Target cell index to live cell index. */
  map: Map<number, number>;
  /** A column with something in it could pair as well with another: which is meant, no file can say. */
  ambiguous: boolean;
}

/**
 * How a table's columns pair (docs/design/sheet-page.md), the same for a push and for the doc taking it: by a header
 * with words in it found once on each side, then by the photos and the cells with something in them each column holds,
 * then by its empty cells, then by place between paired ones. Rows of another width are left out. Null when a side has
 * no rows.
 */
export function pairColumns(live: readonly (readonly CellInfo[])[], target: readonly (readonly CellInfo[])[]): ColumnPairing | null {
  const n = live[0]?.length ?? 0;
  const m = target[0]?.length ?? 0;
  if (!n || !m) return null;
  const header = (cell: CellInfo) => (cell.picture ? '' : cell.text.trim());
  const once = (row: readonly CellInfo[]) => {
    const counts = new Map<string, number>();
    for (const cell of row) counts.set(header(cell), (counts.get(header(cell)) ?? 0) + 1);
    return (cell: CellInfo) => header(cell) !== '' && counts.get(header(cell)) === 1;
  };
  const liveOnce = once(live[0]!);
  const targetOnce = once(target[0]!);
  const column = (rows: readonly (readonly CellInfo[])[], width: number, k: number) => {
    const filled = new Map<string, number>();
    const files = new Map<string, number>();
    let empty = 0;
    for (const row of rows) {
      if (row.length !== width) continue;
      const cell = row[k]!;
      for (const file of cell.files) files.set(file, (files.get(file) ?? 0) + 1);
      if (!cell.picture && cell.text.trim() === '') empty++;
      else filled.set(cell.full, (filled.get(cell.full) ?? 0) + 1);
    }
    return { filled, files, empty };
  };
  const liveColumns = Array.from({ length: n }, (_, k) => column(live, n, k));
  const targetColumns = Array.from({ length: m }, (_, k) => column(target, m, k));
  const overlap = (a: Map<string, number>, b: Map<string, number>) => {
    let shared = 0;
    for (const [key, count] of a) shared += Math.min(count, b.get(key) ?? 0);
    return shared;
  };
  // `shared`: what the two hold alike, without the place every pair gets.
  const weight = (l: number, t: number, shared: boolean | 'strong' = false): number => {
    const a = liveColumns[l]!;
    const b = targetColumns[t]!;
    const named = liveOnce(live[0]![l]!) && targetOnce(target[0]![t]!) && header(live[0]![l]!) === header(target[0]![t]!);
    const evidence = (named ? 1e6 : 0) + 1e4 * overlap(a.files, b.files) + 10 * overlap(a.filled, b.filled);
    const alike = evidence + 0.1 * Math.min(a.empty, b.empty);
    return shared === 'strong' ? evidence : shared ? alike : 1 + alike;
  };
  const pairs = align(Array.from({ length: n }, () => ''), Array.from({ length: m }, () => ''), weight);
  const map = new Map(pairs.map(([l, t]) => [t, l]));
  // Another column between the same paired neighbours that holds as much alike, when one of them has something in it:
  // which is meant no file can say.
  const has = (side: 'live' | 'target', k: number) => {
    const c = (side === 'live' ? liveColumns : targetColumns)[k]!;
    return c.filled.size > 0 || c.files.size > 0;
  };
  let ambiguous = false;
  const pairedL = new Set(pairs.map(([l]) => l));
  const pairedT = new Set(pairs.map(([, t]) => t));
  pairs.forEach(([l, t], k) => {
    const [pl, pt] = k > 0 ? pairs[k - 1]! : [-1, -1];
    const [nl, nt] = k + 1 < pairs.length ? pairs[k + 1]! : [n, m];
    const shared = weight(l, t, true);
    const strong = weight(l, t, 'strong');
    // As alike: holding as much alike, or as much of what tells columns apart (a header, photos, words) when that is
    // something, the empty cells they hold aside.
    const asAlike = (a: number, b: number) => weight(a, b, true) >= shared - 1e-9 || (strong > 0 && weight(a, b, 'strong') >= strong - 1e-9);
    let alike = false;
    for (let o = pl + 1; o < nl; o++) if (o !== l && !pairedL.has(o) && asAlike(o, t) && (has('live', l) || has('live', o))) alike = true;
    for (let o = pt + 1; o < nt; o++) if (o !== t && !pairedT.has(o) && asAlike(l, o) && has('live', l)) alike = true;
    // Sharing nothing, neither is the column the push holds there; sharing something, it is a guess.
    if (alike && shared > 0) ambiguous = true;
    else if (alike) map.delete(t);
  });
  return { live: n, target: m, map, ambiguous };
}

/** A target table cell as column pairing reads it. */
export function cellInfo(json: SerializedNode): CellInfo {
  const summary = cellSummary(json);
  return { full: fullOf(json), text: summary.text, picture: summary.picture, files: filesUnder(json) };
}

function $cellInfo(node: LexicalNode): CellInfo {
  const summary = $cellSummary(node);
  return { full: $fullOfNode(node), text: summary.text, picture: summary.picture, files: $filesUnder(node) };
}

/** How a table's columns pair (pairColumns); a guess is refused as a move is, before anything is written. */
function tableColumns(live: readonly LexicalNode[], targets: readonly SerializedNode[]): ReconcileOptions['columns'] {
  const liveRows = live.filter((row) => row.getType() === 'tablerow' && $isElementNode(row))
    .map((row) => (row as ElementNode).getChildren().map($cellInfo));
  const targetRows = targets.filter((row) => row.type === 'tablerow').map((row) => childrenOf(row).map(cellInfo));
  const pairing = pairColumns(liveRows, targetRows);
  if (!pairing) return undefined;
  if (pairing.ambiguous) throw new CrossingMove(AMBIGUOUS_COLUMNS);
  return pairing;
}

export const AMBIGUOUS_ROWS = 'a row with something in it could be either of two rows the push holds alike; change one row at a time, and push again';

export const TOO_MANY_ROWS = 'the push changes too many rows of a table at once to tell each row apart; push fewer rows at a time';

export const AMBIGUOUS_COLUMNS = 'a column with words in it could be either of two columns the push holds alike; give the new column a header, or add it at the end, and push again';

/**
 * Places the target's children in order: paired ones stay where they are (pairs never cross), new ones are created,
 * then what the target lacks is removed. A paragraph whose text the target clears is created anew, not emptied: text
 * typed into it elsewhere meanwhile would be left with no text node to hold it.
 */
function $placeChildren(
  parent: ElementNode, live: readonly LexicalNode[], liveOwn: readonly SerializedNode[], targets: readonly SerializedNode[],
  match: ReadonlyMap<number, { li: number; exact: boolean }>, paired: Set<number>, options: ReconcileOptions, pending: PendingText,
): void {
  let prev: LexicalNode | null = null;
  for (let ti = 0; ti < targets.length; ti++) {
    const json = targets[ti]!;
    const hit = match.get(ti);
    const emptied = hit && !hit.exact && json.type === 'paragraph' && childrenOf(json).length === 0
      && $isElementNode(live[hit.li]!) && (live[hit.li] as ElementNode).getChildren().some($isTextNode);
    if (hit && emptied) paired.delete(hit.li);
    else if (hit) {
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
    } else if (!$writePicture(node, own, target)) {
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
  if (options.rowMoves) rootJson = $withRowProps(root, rootJson);
  const own = $ownOfNode(root);
  if (stableStringify(own) !== stableStringify(ownOf(rootJson))) root.updateFromJSON(rootJson as never);
  const pending: PendingText = [];
  const files = filesOf(root, rootJson);
  const singleFiles = new Set([...files.live].filter(([src, n]) => n === 1 && files.target.get(src) === 1).map(([src]) => src));
  const rows = { gone: new Set<string>(), made: new Set<string>() };
  $reconcileChildren(root, childrenOf(rootJson), { ...options, singleFiles, files, rows }, pending);
  // A row taken out of one table and put in another: a move, so the note is kept first and comments follow it.
  if (options.moves && options.rowMoves && [...rows.made].some((key) => rows.gone.has(key))) options.onMove?.();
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
