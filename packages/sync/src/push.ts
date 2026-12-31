// A CLI push landed on the live doc (A§17 steps 2-5). The pushed file is merged three ways against its base and the
// doc's own `.md` export (computeMergedTarget), a degenerate push is refused unless forced, and the merged file lands
// in one serverWrite through the identity-preserving reconcile (T6.1): untouched blocks keep their Yjs items, so a
// peer typing in them, and the comment anchors on them, survive. Verify or refuse: the result's export must equal the
// merged target byte for byte (so every region the push did not edit equals the live export), except that a block the
// push wrote itself may be stored as moss writes it, every word kept; otherwise nothing lands and ReconcileRefused
// (409) names the block. `admit` checks the simulated result against the state cap and throws to refuse.
import type { LexicalEditor, SerializedEditorState } from 'lexical';
import type * as Y from 'yjs';
import { splitFrontmatter } from '@moss-desktop/common/markdown-layers';
import { importFrontmatter, isSheetPage, parseFrontmatter, readFrontmatter } from '@moss-multi/core/frontmatter';
import { computeMergedTarget, editsOf, isDegenerate, type MergeBudget, mergeBudget, MergeBudgetExceeded, normalizeEol, withoutFinalEol } from '@moss-multi/core/merge';
import { align, cellInfo, cellLikeness, cellSummary, fullOf, likeness, pairColumns, type SerializedNode } from '@moss-multi/core/reconcile';
import { $importNoteBody, createConverterEditor, exportMarkdown, markdownToState, stateToMarkdown, withSheetWidths } from './converter/index.ts';
import { bodyState, reconcileBody, ReconcileRefused, type ForkTarget } from './reconcile.ts';
import { exportDocMarkdown, exportMirror, type Admit } from './server-doc.ts';

export interface PushInput {
  base: string;
  newText: string;
  force: boolean;
  /** `--suggest`: the merge is written as a fork under a leased client and collected as record ops; the doc is untouched. */
  fork?: ForkTarget;
  /** The merge's work; one per push by default. */
  budget?: MergeBudget;
  /** Called before a push that replaces most of the note or moves blocks lands, so the note as it was is kept first. */
  keepBefore?: () => void;
}

export type PushOutcome =
  | { ok: true; applied: number; failedHunks: string[]; changed: boolean }
  | { ok: false; reason: 'degenerate'; deletedRatio: number }
  /** A suggestion holds body text only; a push that changes the note's properties cannot be suggested. */
  | { ok: false; reason: 'properties' };

/** A file's frontmatter block, when it parses, and its body; a block that does not parse stays body text. */
function partsOf(file: string): { body: string; frontmatter: string; fenced: boolean; hasFrontmatter: boolean } {
  const parts = splitFrontmatter(file);
  const fenced = parts.hasFrontmatter && !parts.error;
  return {
    body: fenced ? parts.body : file,
    frontmatter: fenced ? file.slice(0, file.length - parts.body.length) : '',
    fenced,
    hasFrontmatter: parts.hasFrontmatter,
  };
}

const childrenOf = (node: SerializedNode): SerializedNode[] | null => (Array.isArray(node.children) ? node.children as SerializedNode[] : null);

/** The files of the pictures under `node`. */
function picturesOf(node: SerializedNode, out = new Set<string>()): Set<string> {
  if (node.type === 'image' && typeof node.src === 'string') out.add(node.src);
  for (const child of childrenOf(node) ?? []) picturesOf(child, out);
  return out;
}

/**
 * A touched block, `target`, with each of its children the push left alone swapped back for the live child it came
 * from (recursively), when `live`, its re-import and `target` are the same kind of element; otherwise `target`.
 */
function reuseBlock(live: SerializedNode, reimported: SerializedNode, target: SerializedNode): SerializedNode {
  const liveKids = childrenOf(live);
  const reimportedKids = childrenOf(reimported);
  const targetKids = childrenOf(target);
  if (!liveKids || !reimportedKids || !targetKids || live.type !== target.type || reimported.type !== target.type) return target;
  // A table's rows and a row's cells each re-import as one (keepCells).
  if ((live.type === 'table' || live.type === 'tablerow') && liveKids.length === reimportedKids.length) {
    return { ...target, children: keepCells(liveKids, reimportedKids, targetKids) };
  }
  const children = keepUntouched(liveKids, reimportedKids, targetKids);
  return children ? { ...target, children } : target;
}

/**
 * The converter does not re-import every export exactly (a fence inside a 4-backtick block, entity spaces), so a
 * target node the merge left as the export wrote it is swapped back for the live node it came from, and only edited
 * nodes are re-imported. Each run of nodes whose re-import differs from the live tree is swapped whole, when the
 * target keeps the whole run in place; a single such node the push edited keeps its untouched children the same way.
 * Returns null when the runs cannot be placed.
 */
function keepUntouched(live: SerializedNode[], reimported: SerializedNode[], target: SerializedNode[]): SerializedNode[] | null {
  const reimportedSigs = reimported.map(fullOf);
  const kept = new Map(align(reimportedSigs, target.map(fullOf)));
  const anchors = align(reimportedSigs, live.map(fullOf));
  anchors.push([reimported.length, live.length]);
  const swaps = new Map<number, { end: number; blocks: SerializedNode[] }>();
  let r = 0;
  let l = 0;
  for (const [ri, li] of anchors) {
    // Where the target holds what sits between reimported[r - 1] and reimported[ri].
    const before = r === 0 ? -1 : kept.get(r - 1);
    const after = ri === reimported.length ? target.length : kept.get(ri);
    if (ri > r) {
      // reimported[r, ri) is how live[l, li) re-imports: swap it back when the target kept all of it, in order.
      const start = kept.get(r);
      let whole = start !== undefined;
      for (let k = r + 1; whole && k < ri; k++) whole = kept.get(k) === start! + (k - r);
      // Empty paragraphs leading the run re-import as nothing (a Sheet's intro line not yet written): they stay as
      // they are, before it.
      let lead = 0;
      while (!whole && li - l - lead > ri - r && isEmptyParagraph(live[l + lead]!)) lead++;
      if (whole) {
        swaps.set(start!, { end: start! + (ri - r), blocks: live.slice(l, li) });
      } else if (ri - r === 1 && li - l - lead === 1 && before !== undefined && after === before + 2) {
        // One node, edited by the push: it is the one target node between its kept neighbours.
        swaps.set(before + 1, { end: before + 2, blocks: [...live.slice(l, l + lead), reuseBlock(live[l + lead]!, reimported[r]!, target[before + 1]!)] });
      } else {
        return null;
      }
    } else if (li > l) {
      // live[l, li) re-imports as nothing: restore it where its neighbours are still adjacent. Empty paragraphs (moss's
      // line before a picture in a cell) stay right after the node before them, also when the push wrote new nodes there
      // (a caption under the first picture), and before what took the place of the node after them (a swapped photo, an
      // edited table under a Sheet's intro line); when text took it (a cleared cell), they go.
      const empties = live.slice(l, li).every(isEmptyParagraph);
      if (before === undefined) return null;
      if (after === before + 1) swaps.set(after, { end: after, blocks: live.slice(l, li) });
      else if (empties && (after !== undefined ? after > before + 1 : target[before + 1] !== undefined && target[before + 1]!.type !== 'paragraph')) {
        swaps.set(before + 1, { end: before + 1, blocks: live.slice(l, li) });
      } else if (!empties || after !== undefined) return null;
    }
    r = ri + 1;
    l = li + 1;
  }
  if (swaps.size === 0) return target;
  const out: SerializedNode[] = [];
  for (let t = 0; t <= target.length;) {
    const swap = swaps.get(t);
    if (swap) out.push(...swap.blocks);
    if (swap && swap.end > t) {
      t = swap.end;
      continue;
    }
    if (t < target.length) out.push(target[t]!);
    t++;
  }
  return out;
}

/**
 * A table's rows or a row's cells, each target one matched with the live one it came from the way the doc matches them
 * (docs/design/sheet-page.md): an untouched one first, then by its pictures' files, then by the children it keeps, then
 * by its place between matched ones. An untouched one is swapped back, an edited one keeps its untouched children, a
 * target one left over is new.
 */
function keepCells(live: SerializedNode[], reimported: SerializedNode[], target: SerializedNode[]): SerializedNode[] {
  const reimportedSigs = reimported.map(fullOf);
  const targetSigs = target.map(fullOf);
  const pictures = reimported.map((node) => picturesOf(node));
  const targetPictures = target.map((node) => picturesOf(node));
  const children = (node: SerializedNode) => (childrenOf(node) ?? []).map(fullOf);
  const reimportedChildren = reimported.map(children);
  const targetChildren = target.map(children);
  // Each cell summed up, and each row's text, once.
  const summaries = (node: SerializedNode) => (childrenOf(node) ?? []).map((cell) => cellSummary(cell));
  const reimportedSummaries = reimported.map(summaries);
  const targetSummaries = target.map(summaries);
  const text = (node: SerializedNode): string => (typeof node.text === 'string' ? node.text : (childrenOf(node) ?? []).map(text).join(''));
  const reimportedText = reimported.map(text);
  const targetText = target.map(text);
  // A row's cells follow the table's columns (a column added or removed takes its cell in every row), paired as the
  // doc pairs them (pairColumns).
  const rows = (nodes: SerializedNode[]) => nodes.filter((node) => node.type === 'tablerow').map((row) => (childrenOf(row) ?? []).map(cellInfo));
  const columns = reimported[0]?.type === 'tablerow' && target[0]?.type === 'tablerow' ? pairColumns(rows(reimported), rows(target)) : null;
  const shared = (i: number, j: number): number => {
    const own = reimportedChildren[i]!;
    const to = targetChildren[j]!;
    const was = reimportedSummaries[i]!;
    const now = targetSummaries[j]!;
    let score = 0;
    if (columns && own.length === columns.live && to.length === columns.target) {
      for (const [t, l] of columns.map) score += cellLikeness(was[l]!, now[t]!, own[l] === to[t]);
      return score;
    }
    const left = [...own];
    to.forEach((child, t) => {
      const at = left.indexOf(child);
      if (at < 0) return;
      left.splice(at, 1);
      score += cellLikeness(now[t]!, now[t]!, true);
    });
    return score;
  };
  const weight = (i: number, j: number): number => {
    // Kept whole first, then by its pictures, then by the cells it kept, then by place (as the doc pairs them).
    if (reimportedSigs[i] === targetSigs[j]) return 1e9;
    let w = 1 + shared(i, j) + 0.1 * likeness(reimportedText[i]!, targetText[j]!);
    for (const file of pictures[i]!) if (targetPictures[j]!.has(file)) w += 1e6;
    return w;
  };
  const pairs = align(reimported.map((node) => String(node.type)), target.map((node) => String(node.type)), weight);
  const from = new Map(pairs.map(([i, j]) => [j, i]));
  // A row whose text is the same keeps its cells as they are only while each column is still in its place.
  const inPlace = !columns || (columns.live === columns.target && [...columns.map].every(([t, l]) => t === l) && columns.map.size === columns.target);
  return target.map((node, j) => {
    const i = from.get(j);
    if (i === undefined) return node;
    if (reimportedSigs[i] === targetSigs[j] && inPlace) return live[i]!;
    const liveCells = childrenOf(live[i]!);
    const reimportedCells = childrenOf(reimported[i]!);
    const targetCells = childrenOf(node);
    if (!columns || from.get(0) !== 0 || !liveCells || !reimportedCells || !targetCells || liveCells.length !== columns.live
      || reimportedCells.length !== columns.live || targetCells.length !== columns.target) {
      return reuseBlock(live[i]!, reimported[i]!, node);
    }
    return {
      ...node,
      children: targetCells.map((cell, t) => {
        const l = columns.map.get(t);
        if (l === undefined) return cell;
        return fullOf(reimportedCells[l]!) === fullOf(cell) ? liveCells[l]! : reuseBlock(liveCells[l]!, reimportedCells[l]!, cell);
      }),
    };
  });
}

const blocksOf = (state: SerializedEditorState): SerializedNode[] => state.root.children as unknown as SerializedNode[];

const isEmptyParagraph = (node: SerializedNode): boolean => node.type === 'paragraph' && childrenOf(node)?.length === 0;

/** `blocks` without the empty paragraphs that end it. */
function withoutTrailingEmpty(blocks: SerializedNode[]): SerializedNode[] {
  let end = blocks.length;
  while (end > 0 && isEmptyParagraph(blocks[end - 1]!)) end--;
  return end === blocks.length ? blocks : blocks.slice(0, end);
}

/**
 * The target, block by block, for a push that edits a run of blocks the converter cannot re-import exactly: each live
 * block is found in `current` by its own export, a block no edit touches stays as it is, and each run of touched
 * blocks is re-imported from its own new text alone (a single touched block keeps its untouched children). Throws
 * ReconcileRefused when the blocks cannot be found.
 */
function spliceByBlock(liveState: SerializedEditorState, current: string, target: string, budget: MergeBudget): SerializedNode[] {
  const live = blocksOf(liveState);
  if (live.length === 0) return blocksOf(markdownToState(target));
  const editor = createConverterEditor();
  const bounds: number[] = [];
  let cursor = 0;
  for (const block of live) {
    editor.setEditorState(editor.parseEditorState({ ...liveState, root: { ...liveState.root, children: [block] } } as never));
    const text = exportMarkdown(editor);
    const at = current.indexOf(text, cursor);
    if (at < 0 || current.slice(cursor, at).trim() !== '') throw new ReconcileRefused('unverified', 'a block of this note cannot be placed in its export, so the push cannot be applied block by block');
    bounds.push(bounds.length === 0 ? 0 : at);
    cursor = at + text.length;
  }
  if (current.slice(cursor).trim() !== '') throw new ReconcileRefused('unverified', 'a block of this note cannot be placed in its export, so the push cannot be applied block by block');
  bounds.push(current.length);
  // Block i owns [bounds[i], bounds[i + 1]): its text and the separator after it.
  // Coarser edits only touch more blocks, so this diff never refuses; edits are disjoint and in order, so both scans are linear.
  const edits = editsOf(current, target, budget, false);
  const touched = live.map(() => false);
  for (let i = 0, first = 0; i < live.length; i++) {
    const from = bounds[i]!;
    const to = bounds[i + 1]!;
    while (first < edits.length && edits[first]!.end < from) first++;
    for (let k = first; k < edits.length && edits[k]!.start <= to && !touched[i]; k++) {
      const { start, end } = edits[k]!;
      touched[i] = start === end ? from <= start && start <= to : start < to && end > from;
    }
  }
  const sums = [0];
  for (const edit of edits) sums.push(sums.at(-1)! + edit.text.length - (edit.end - edit.start));
  /** Where `at` in `current` lands in `target`; an insertion at `at` itself counts only for the end of a run. */
  const shift = (at: number, end: boolean): number => {
    // The edits before `at` are a prefix of the list: found by binary search.
    let lo = 0;
    let hi = edits.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const edit = edits[mid]!;
      if (edit.end < at || (edit.end === at && (end || edit.start < at))) lo = mid + 1;
      else hi = mid;
    }
    return at + sums[lo]!;
  };
  const out: SerializedNode[] = [];
  for (let i = 0; i < live.length;) {
    if (!touched[i]) {
      out.push(live[i]!);
      i++;
      continue;
    }
    let j = i;
    while (j < live.length && touched[j]) j++;
    const text = target.slice(shift(bounds[i]!, false), shift(bounds[j]!, true));
    const imported = text.trim() === '' ? [] : blocksOf(markdownToState(text));
    const reimported = j - i === 1 && imported.length === 1 ? blocksOf(markdownToState(current.slice(bounds[i]!, bounds[j]!))) : [];
    if (reimported.length === 1) out.push(reuseBlock(live[i]!, reimported[0]!, imported[0]!));
    else out.push(...imported);
    i = j;
  }
  return out;
}

/** Counts `\n\n` separators before `at`: the 1-based block `at` falls in, as the file reads. */
function blockAt(text: string, at: number): number {
  let block = 1;
  for (let next = text.indexOf('\n\n'); next >= 0 && next < at; next = text.indexOf('\n\n', next + 2)) block++;
  return block;
}

function firstLine(text: string, start: number): string {
  const end = text.indexOf('\n', start + 1);
  const line = text.slice(start, end < 0 ? text.length : end).trim();
  return line.length > 60 ? `${line.slice(0, 57)}...` : line;
}

/**
 * Why `actual` is refused: the first block where it differs from `expected`, named by its number and first line. A
 * block the live doc already held is one the pull wrote; any other is the push's own, which moss would store differently.
 */
function mismatch(expected: string, actual: string, current: string): string {
  let at = 0;
  while (at < expected.length && at < actual.length && expected.charCodeAt(at) === actual.charCodeAt(at)) at++;
  const start = expected.lastIndexOf('\n\n', at - 1) + 1;
  const end = expected.indexOf('\n\n', at);
  const block = expected.slice(start, end < 0 ? expected.length : end);
  const quoted = firstLine(expected, start);
  const name = `block ${blockAt(expected, at)}${quoted ? ` ("${quoted}")` : ''}`;
  if (block && current.includes(block)) {
    return `${name} would not land exactly as pushed, so nothing changed; pull and push again, leaving that block as the pull wrote it`;
  }
  const stored = firstLine(actual, actual.lastIndexOf('\n\n', at - 1) + 1);
  return `${name} would be stored differently${stored ? ` (as "${stored}")` : ''}, so nothing changed; write it the way moss writes Markdown (for example *emphasis*, **strong**, \`\`\`javascript) and push again`;
}

/** Blocks are split at blank lines; a run of them (a push's extra blank lines) holds no words and is one break. */
function textBlocks(text: string): string[] {
  const blocks: string[] = [];
  let lines: string[] = [];
  for (const line of [...text.split('\n'), '']) {
    if (/[^ \t]/.test(line)) lines.push(line);
    else if (lines.length) {
      blocks.push(lines.join('\n'));
      lines = [];
    }
  }
  return blocks;
}

/**
 * `text` without ASCII spaces and punctuation, where Markdown's own marks live: its words, and every other character
 * (a no-break space, an emoji) kept in order.
 */
const wordsOf = (text: string): string => text.replace(/[\t\n\r !-/:-@[-`{-~]+/g, ' ').replace(/^ | $/g, '');

/**
 * Whether `actual` is `expected` with only blocks the push wrote itself stored as moss writes them (a table's cell
 * padding, `*` bullets, extra blank lines): block for block, each that differs is one the live note did not hold,
 * is moss's own export of that block's text, and keeps every character but ASCII spaces and punctuation. A block the
 * pull wrote must still land exactly.
 */
function storedAsMossWrites(expected: string, actual: string, current: string): boolean {
  const want = textBlocks(expected);
  const got = textBlocks(actual);
  if (want.length !== got.length) return false;
  const held = new Set(textBlocks(current));
  // One converter editor reads every block: an import replaces its root.
  let editor: LexicalEditor | null = null;
  const asMossWrites = (text: string): string => {
    const reader = (editor ??= createConverterEditor());
    reader.update(() => $importNoteBody(text), { discrete: true });
    return withoutFinalEol(exportMarkdown(reader));
  };
  for (let i = 0; i < want.length; i++) {
    const block = want[i]!;
    const stored = got[i]!;
    if (block === stored) continue;
    if (held.has(block) || wordsOf(block) !== wordsOf(stored)) return false;
    // And moss reads what it wrote back as the same block: a four-backtick fence written with three is not.
    if (asMossWrites(block) !== stored || asMossWrites(stored) !== stored) return false;
  }
  return true;
}

const MOVED_ROW = 'a table row this push moves was changed or moved since its base';
/** A picture in a table row, by its file. */
const ROW_PHOTO = /!\[[^\]]*\]\(<?([^)\s>]+)/g;

const OVER_BUDGET = 'the push changes too many places in a note that changed since it was pulled to merge them safely, so nothing changed; pull and push again';

/** Whether the pushed file is a Sheet's (docs/design/sheet-page.md): by its frontmatter block, or the note's own without one. */
function pushesSheet(live: Y.Doc, file: string): boolean {
  const parts = partsOf(normalizeEol(file));
  return isSheetPage(parts.fenced ? parseFrontmatter(parts.frontmatter) : readFrontmatter(live));
}

/** A merge past its budget lands nothing: it is refused (409) before anything is written. */
export function landPush(live: Y.Doc, noteId: string, input: PushInput, origin: unknown, admit?: Admit): PushOutcome {
  try {
    return withSheetWidths(pushesSheet(live, input.newText), () => landMerged(live, noteId, input, origin, input.budget ?? mergeBudget(), admit));
  } catch (error) {
    if (error instanceof MergeBudgetExceeded) throw new ReconcileRefused('unverified', OVER_BUDGET);
    throw error;
  }
}

function landMerged(live: Y.Doc, noteId: string, input: PushInput, origin: unknown, budget: MergeBudget, admit?: Admit): PushOutcome {
  const base = normalizeEol(input.base);
  const next = normalizeEol(input.newText);
  const current = exportDocMarkdown(live, noteId);
  // A push against the doc as it is (nothing changed since its base) lands whole, however much it deletes; the note as
  // it was is kept first. A push that merges with the doc's own edits keeps the degenerate guard, and so does an empty
  // file, which is more often a save cut short than a note emptied.
  const fastForward = withoutFinalEol(current) === withoutFinalEol(base) && next.trim() !== '';
  const merge = computeMergedTarget(current, base, next, { refuseDegenerate: !input.force && !fastForward, budget });
  if (merge.degenerate) return { ok: false, reason: 'degenerate', deletedRatio: merge.deletedRatio };
  if (merge.target === current) return { ok: true, applied: 0, failedHunks: merge.failedHunks, changed: false };
  // A table row the push carries unchanged is in the merge as often as in the note now: else half a move landed (a row
  // lost, or doubled beside someone's change to it or their own move of it). Both halves land, or the push is refused.
  if (!fastForward) {
    const rows = (text: string) => text.split('\n').reduce((n, line) => (/^\s*\|/.test(line) && !/^[\s|:-]+$/.test(line) ? n.set(line, (n.get(line) ?? 0) + 1) : n), new Map<string, number>());
    const [was, pushed, now, merged] = [base, next, current, merge.target].map(rows);
    if ([...was!].some(([row, n]) => pushed!.get(row) === n && (merged!.get(row) ?? 0) !== (now!.get(row) ?? 0))) throw new ReconcileRefused('unverified', MOVED_ROW);
    // A row the push moves and edits is no longer the same line: its photos, each in one row on both sides, say which
    // row it is. One of them in more or fewer rows of the merge than of the note now: half the move landed.
    const photos = (counts: Map<string, number>) => {
      const out = new Map<string, number>();
      for (const [row, n] of counts) for (const [, src] of row.matchAll(ROW_PHOTO)) out.set(src!, (out.get(src!) ?? 0) + n);
      return out;
    };
    const [wasPhotos, pushedPhotos, nowPhotos, mergedPhotos] = [was!, pushed!, now!, merged!].map(photos);
    if ([...wasPhotos!].some(([src, n]) => n === 1 && pushedPhotos!.get(src) === 1 && (mergedPhotos!.get(src) ?? 0) !== (nowPhotos!.get(src) ?? 0))) throw new ReconcileRefused('unverified', MOVED_ROW);
  }
  const target = partsOf(merge.target);
  const expected = withoutFinalEol(target.body);
  const currentParts = partsOf(current);
  const writesProperties = target.frontmatter !== currentParts.frontmatter && (target.fenced || !target.hasFrontmatter);
  if (input.fork && writesProperties) return { ok: false, reason: 'properties' };
  const state = markdownToState(target.body);
  const fullState = bodyState(live);
  // Trailing empty paragraphs (a fresh note's only one, or a line a person just started) export as nothing, so no
  // pushed text can be theirs: they stay last, as they are, and a pushed block never takes one over, so typing that
  // is still on its way to the server lands in its own paragraph.
  const liveBlocks = blocksOf(fullState);
  const trailing = liveBlocks.slice(withoutTrailingEmpty(liveBlocks).length);
  const liveState = trailing.length ? { ...fullState, root: { ...fullState.root, children: liveBlocks.slice(0, -trailing.length) } } as SerializedEditorState : fullState;
  const merged = keepUntouched(blocksOf(liveState), withoutTrailingEmpty(blocksOf(markdownToState(currentParts.body))), blocksOf(state))
    ?? spliceByBlock(liveState, currentParts.body, target.body, budget);
  const blocks = trailing.length ? [...withoutTrailingEmpty(merged), ...trailing] : merged;
  const root = { ...state.root, children: blocks } as unknown as SerializedEditorState['root'];
  try {
    // A push may change only payload text (a code block's code), which the note's own update does not show.
    let wrotePayloads = false;
    const admitting: Admit = (diff, payloads) => {
      admit?.(diff, payloads);
      wrotePayloads = payloads.length > 0;
    };
    if (fastForward && !input.fork && isDegenerate(base, next, merge.deletedRatio)) input.keepBefore?.();
    const beside = {
      mutate(doc: Y.Doc) {
        // Properties are structured, not converted text: they are written only when the push changed the block, and
        // stay as they are when the file's frontmatter block does not parse.
        if (writesProperties) importFrontmatter(doc, target.frontmatter, origin);
      },
      verify(mirror: Parameters<typeof exportMirror>[0]) {
        const body = withoutFinalEol(partsOf(exportMirror(mirror, noteId)).body);
        if (body !== expected && !storedAsMossWrites(expected, body, currentParts.body)) {
          throw new ReconcileRefused('unverified', mismatch(expected, body, currentParts.body));
        }
      },
    };
    // Blocks moved are written anew where they now are (anchors on them orphan), in one pass: the note is kept first.
    const changedNote = reconcileBody(live, { ...state, root }, origin, admitting, beside, undefined, input.fork, input.fork ? false : () => input.keepBefore?.());
    return { ok: true, applied: merge.applied, failedHunks: merge.failedHunks, changed: changedNote || wrotePayloads };
  } catch (error) {
    if (error instanceof ReconcileRefused && error.reason !== 'unverified' && error.reason !== 'moved') {
      // The reconcile's own check (its result against the composed tree) names no block: name the one that differs. A
      // move it refused says what moved.
      let composed = '';
      try {
        composed = withoutFinalEol(stateToMarkdown({ ...state, root }));
      } catch {
        // Unparseable: the message names the first block.
      }
      throw new ReconcileRefused('unverified', mismatch(expected, composed, currentParts.body));
    }
    throw error;
  }
}
