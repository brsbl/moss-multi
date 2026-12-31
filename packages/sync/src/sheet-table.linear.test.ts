// A long table: a push that appends rows to it, or changes every row, costs time linear in its rows, and one that
// changes too many alike rows at once to tell them apart is refused cleanly instead of running long. @p:agt-1
import { describe, expect, it } from 'vitest';
import { doubling, expectLinearTime } from '../../../scripts/lib/linear-time.mjs';
import * as Y from 'yjs';
import { TOO_MANY_ROWS } from '@moss-multi/core/reconcile';
import { landPush } from './push.ts';
import { exportDocMarkdown, importBody } from './server-doc.ts';

const SHEET = '---\npage: sheet\n---\n';
function docOf(file: string): Y.Doc {
  const doc = new Y.Doc();
  const end = file.indexOf('---\n', 4) + 4;
  importBody(doc, file.slice(end), undefined, file.slice(0, end));
  return doc;
}
const table = (rows: readonly string[]) => `${SHEET}| Coats | Shoes | Bags |\n| --- | --- | --- |\n${rows.join('\n')}\n`;
/** Pushes `edit` of a table of `n` rows; returns how it went and the ms it took. */
function push(n: number, row: (k: number) => string, edit: (body: string[], n: number) => string[]) {
  const live = docOf(table(Array.from({ length: n }, (_, k) => row(k))));
  const base = exportDocMarkdown(live);
  const lines = base.split('\n');
  const at = lines.findIndex((line) => line.startsWith('| ---')) + 1;
  const next = [...lines.slice(0, at), ...edit(lines.slice(at).filter((line) => line.startsWith('|')), n)].join('\n');
  const start = performance.now();
  let outcome: unknown;
  try {
    outcome = landPush(live, 'note-1', { base, newText: next, force: false }, 'test-push');
  } catch (error) {
    outcome = error;
  }
  return { outcome, ms: performance.now() - start, live, next };
}
const row = (k: number) => `| Coat ${k} | Wool ${k} | Long ${k} |`;
const appended = (body: string[], n: number) => [...body, ...Array.from({ length: n }, (_, k) => `| Belt ${k} | Felt | Short |`)];

describe('a push to a long table', { timeout: 300_000 }, () => {
  it('that appends as many rows as it has lands in time linear in its rows', async () => {
    const { outcome, live, next } = push(200, row, appended);
    expect(outcome).toMatchObject({ ok: true, changed: true });
    expect(exportDocMarkdown(live)).toBe(next);
    await expectLinearTime({ shape: 'rows appended', sizes: doubling(100, 400), warmup: [50], slack: 150, measure: (n: number) => push(n, row, appended).ms });
  });

  it('that changes a cell in every row lands in time linear in its rows', async () => {
    const edited = (body: string[]) => body.map((line) => line.replace(/\| Wool (\d+) \|/, '| Linen $1 |'));
    expect(push(200, row, edited).outcome).toMatchObject({ ok: true, changed: true });
    await expectLinearTime({ shape: 'every row edited', sizes: doubling(100, 400), warmup: [50], slack: 150, measure: (n: number) => push(n, row, edited).ms });
  });

  it('of more alike rows than it can tell apart is refused cleanly, and nothing lands', () => {
    // Rows alike but for one cell, and as many new ones: each new row shares its two empty cells with every old row.
    const alike = (k: number) => `| Coat ${k} |  |  |`;
    const { outcome, live } = push(1100, alike, (body, n) => [...body, ...Array.from({ length: n }, (_, k) => `| Belt ${k} |  |  |`)]);
    expect(String(outcome)).toContain(TOO_MANY_ROWS);
    expect(exportDocMarkdown(live)).toBe(exportDocMarkdown(docOf(table(Array.from({ length: 1100 }, (_, k) => alike(k))))));
  });
});
