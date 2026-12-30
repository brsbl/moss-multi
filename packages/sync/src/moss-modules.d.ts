// The two vendored converter modules the DocDO reaches through converter/index.ts. Declared here so the sync and
// apps/web typechecks stop at the vendor boundary; tsconfig.converter.json checks the real closure.
declare module '@moss-desktop/renderer/editor/markdown/pipeline' {
  export interface NoteBodyImportOptions {
    comments?: unknown;
    layout?: unknown;
  }
  /** Call inside editor.update(); replaces the root's children. */
  export function $importNoteBody(markdown: string, options?: NoteBodyImportOptions): void;
  /** Call inside editor.read() or editor.update(). */
  export function $exportNoteBody(): string;
}

declare module '@moss-desktop/renderer/editor/markdown/transformers' {
  import type { Transformer } from '@lexical/markdown';
  import type { Klass, LexicalNode } from 'lexical';

  export const MARKDOWN_EDITOR_TRANSFORMERS: Transformer[];
  export const MARKDOWN_EDITOR_NODES: Klass<LexicalNode>[];
}

declare module '@moss-desktop/renderer/editor/markdown/fixes' {
  import type { StateConfig } from 'lexical';
  /** A Sheet's shared column widths on its table (docs/design/sheet-page.md). */
  export const sheetWidthsState: StateConfig<'mossSheetWidths', number[] | null>;
  /** Runs a conversion of a Sheet's body: its tables' width comments are their shared widths, read and written back. */
  export function withSheetWidths<T>(sheet: boolean, run: () => T): T;
}

declare module '@moss-desktop/common/markdown-layers' {
  export const FRONTMATTER_EXPANSION_ERROR: string;
  export function splitFrontmatter(raw: string): { body: string; hasFrontmatter: boolean; error?: string };
}

declare module '@moss-desktop/renderer/editor/markdown/format-whitespace' {
  import type { TextNode } from 'lexical';
  export function $normalizeFormatWhitespace(node: TextNode): void;
}

declare module '@moss-desktop/renderer/editor/utils/formula-runtime' {
  export interface FormulaInput {
    noteId: string; noteTitle: string; formulaId: string; name: string | null;
    expression: string; result: string; stale: boolean;
  }
  export function evaluateWorkspaceFormulas(inputs: FormulaInput[]): {
    byKey: Map<string, FormulaInput & { sourceMode: string }>;
  };
  export function findFormulaPatternAtCursor(
    textContent: string,
    cursorOffset: number,
    options?: { allowEmptyExpression?: boolean; allowInlineAnonymous?: boolean },
  ): { startIndex: number; endIndex: number; equalsIndex: number; name: string | null; expression: string } | null;
}

declare module '@moss-desktop/common/utils' {
  export function stripWikiLinks(text: string): string;
}

declare module '@moss-desktop/renderer/editor/markdown/linear-import' {
  /** Lines kept literal at a budget, and the work charged, over all imports (measure/doc-worker.ts reports them). */
  export const linearImportStats: { cut: number; spent: number; peakLineShare: number; peakImportShare: number };
  /** What an import under refusingSpentImports throws once its work budget is spent. */
  export const IMPORT_BUDGET_SPENT: string;
  export function refusingSpentImports<T>(run: () => T): T;
}
