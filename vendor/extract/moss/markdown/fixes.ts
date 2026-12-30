import { $getState, $isTextNode, $setSelection, $setState, createState, type LexicalNode } from 'lexical';
import { parseFormulaMarkdownPayload } from '../utils/formula-runtime';

// Converter fixes called from seams in markdown/transformers.ts (A§12; docs/DEVIATIONS.md).

interface FormulaIdScope {
  seen: Map<string, number>;
  used: Set<string>;
}

let formulaIds: FormulaIdScope | null = null;

// Formulas imported without `id=` get ids derived from their payload and occurrence, so the client, the DocDO
// and the CLI mint the same ids for the same markdown (S-conv B9). Every id the markdown already carries is
// reserved first, so a minted id never repeats one in the same note. Nested imports share the outer scope.
export function withImportFormulaIds<T>(markdown: string, run: () => T): T {
  const outer = formulaIds;
  formulaIds = outer ?? { seen: new Map(), used: authoredFormulaIds(markdown) };
  try {
    return run();
  } finally {
    formulaIds = outer;
  }
}

function authoredFormulaIds(markdown: string): Set<string> {
  const ids = new Set<string>();
  for (const [, payload] of markdown.matchAll(/\{\{([^{}\n]+)\}\}/g)) {
    const id = parseFormulaMarkdownPayload(payload)?.formulaId;
    if (id) ids.add(id);
  }
  return ids;
}

// `{ formulaId }` inside an import; `{}` elsewhere, where live typing keeps FormulaNode's random id.
export function importFormulaId(payload: string): { formulaId?: string } {
  if (!formulaIds) return {};
  let seen = formulaIds.seen.get(payload) ?? 0;
  let formulaId = deterministicId(`${payload}\u0000${seen}`);
  while (formulaIds.used.has(formulaId)) {
    seen += 1;
    formulaId = deterministicId(`${payload}\u0000${seen}`);
  }
  formulaIds.seen.set(payload, seen + 1);
  formulaIds.used.add(formulaId);
  return { formulaId };
}

const OFFSETS = [0x811c9dc5, 0x01000193, 0x6c62272e, 0x9e3779b9];

function deterministicId(seed: string): string {
  const hex = OFFSETS.map((offset) => {
    let hash = offset >>> 0;
    for (let i = 0; i < seed.length; i += 1) {
      hash ^= seed.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }).join('');
  const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// An element transformer rejecting its line returns false so the line stays text (S-conv §1.2). On import Lexical
// has already cleared the line from `children[0]`, so it is put back first. While typing, `children` is the text
// after the caret and nothing was cleared, so it is left alone. Moss returned undefined on rejected IMAGE and
// TABLE lines, which dropped them.
export function $rejectLine(children: LexicalNode[], match: string[] & { input?: string }, isImport: boolean): false {
  const [line] = children;
  if (isImport && $isTextNode(line) && match.input !== undefined) line.setTextContent(match.input);
  return false;
}

let documentImport = false;

// A whole-document import runs with no selection (SP2). While a RangeSelection exists, every remove() and
// insertAfter() pays getIndexWithinParent(), which made a 2 MB import quadratic in blocks (54 s of workerd CPU).
// Like moss's agent-content replace, it drops any selection first; the transformers then add none.
export function $withDocumentImport<T>(run: () => T): T {
  const outer = documentImport;
  documentImport = true;
  $setSelection(null);
  try {
    return run();
  } finally {
    documentImport = outer;
  }
}

// Moss's TABLE and raw-URL transformers put the caret after what they insert. Typing and moss's paste conversion
// keep that; a whole-document import skips it.
export function $selectEndOutsideDocumentImport(node: LexicalNode): void {
  if (!documentImport) node.selectEnd();
}

// A Sheet's shared column widths (docs/design/sheet-page.md). Elsewhere a table's widths are per viewer and never leave
// the doc; on a Sheet they are the note's own: a resize is shared, and the `moss-table-column-widths` comment a file
// carries is read into this state and written back, so a file round-trips unchanged.
const isWidths = (value: unknown): value is number[] =>
  Array.isArray(value) && value.length > 0 && value.every((width) => typeof width === 'number' && Number.isFinite(width) && width > 0);

export const sheetWidthsState = createState('mossSheetWidths', {
  parse: (value: unknown): number[] | null => (isWidths(value) ? [...value] : null),
  isEqual: (a: number[] | null, b: number[] | null) =>
    a === b || (!!a && !!b && a.length === b.length && a.every((width, index) => width === b[index])),
});

let sheetBody = false;

/** Runs a conversion of a Sheet's body (`sheet`), whose width comments are its tables' shared widths. */
export function withSheetWidths<T>(sheet: boolean, run: () => T): T {
  const outer = sheetBody;
  sheetBody = sheet;
  try {
    return run();
  } finally {
    sheetBody = outer;
  }
}

/** An imported width comment: on a Sheet, also the table's shared widths. */
export function $importSheetWidths(table: LexicalNode, widths: number[]): void {
  if (sheetBody) $setState(table, sheetWidthsState, [...widths]);
}

/** On a Sheet, the width comment to write before a table with shared widths; otherwise none. */
export function $sheetWidthsComment(table: LexicalNode, format: (widths: readonly number[]) => string | null): string | null {
  const widths = sheetBody ? $getState(table, sheetWidthsState) : null;
  return widths ? format(widths) : null;
}
