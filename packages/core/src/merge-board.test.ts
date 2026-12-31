// A Sheet board's captions: an agent captions every picture of a board, maybe adds a section, while someone edits the
// doc. @p:agt-1
import { describe, expect, it } from 'vitest';
import { computeMergedTarget, mergeBudget, MERGE_WORK } from './merge.ts';

const photo = (n: number | string) => `\\n![p${n}.png](assets/p${n}.png)`;
/** A board of `sections` sections of `rows` rows of three pictures each, as moss's drop writes them. */
function board(sections: number, rows: number): string {
  let n = 0;
  const parts = ['---\npage: sheet\n---\nReferences for the second act.'];
  for (let s = 1; s <= sections; s++) {
    const body = Array.from({ length: rows }, () => `| ${[0, 1, 2].map(() => photo(++n)).join(' | ')} |`);
    parts.push(`## Section ${s}\n\n| Shapes | Fabrics | Details |\n| --- | --- | --- |\n${body.join('\n')}`);
  }
  return parts.join('\n\n');
}
/** A caption under every picture. */
const captioned = (text: string, words: string) =>
  text.replace(/(!\[p(\d+)\.png\]\(assets\/p\d+\.png\))/g, (_all, image: string, n: string) => `${image}\\n\\nSource: ${n} ${words}`);
const typed = (text: string) => text.replace('References for the second act.', 'References for the second act, typed.');

describe('a push that captions a whole board', () => {
  it('lands with a new section after its one table of 72 pictures, drifted or not', () => {
    const base = board(1, 24);
    const next = `${captioned(base, 'warm wool, long cut')}\n\n## Shoes\n\nBoots and sandals.`;
    for (const current of [base, typed(base)]) {
      const merge = computeMergedTarget(current, base, next, { refuseDegenerate: true });
      expect(merge.degenerate).toBe(false);
      expect(merge.deletedRatio).toBe(0);
      expect(merge.failedHunks).toEqual([]);
      expect(merge.target).toBe(current === base ? next : typed(next));
    }
  });

  it('still refuses a real mass deletion that also adds a section', () => {
    const base = board(1, 24);
    const lines = base.split('\n');
    const next = `${lines.slice(0, -20).join('\n')}\n\n## Shoes\n\nBoots and sandals.`;
    expect(computeMergedTarget(base, base, next, { refuseDegenerate: true }).degenerate).toBe(true);
  });

  it('lands 192 pictures in four sections with long captions and a new heading, on a small share of the budget', () => {
    const base = board(4, 16);
    const next = `${captioned(base, `${'x'.repeat(10)}${' wool and linen'.repeat(20)}`)}\n\n## Shoes`;
    const budget = mergeBudget();
    const merge = computeMergedTarget(typed(base), base, next, { refuseDegenerate: true, budget });
    expect(merge.degenerate).toBe(false);
    expect(merge.failedHunks).toEqual([]);
    expect(merge.target).toBe(typed(next));
    expect(MERGE_WORK - budget.work).toBeLessThan(MERGE_WORK / 20);
  });
});

describe('a caption and a changed picture in one cell', () => {
  const base = board(1, 2);
  const replaced = base.replace('![p1.png](assets/p1.png)', '![q9.png](assets/q9.png)');
  const next = captioned(base, 'coat');
  it('a caption pushed for a picture the doc replaced does not land under the new one; the other rows\' do', () => {
    const merge = computeMergedTarget(replaced, base, next);
    expect(merge.failedHunks).toHaveLength(1);
    expect(merge.target).not.toContain('q9.png)\\n\\nSource: 1');
    expect(merge.target).toContain('![q9.png](assets/q9.png) |');
    expect(merge.target).toContain(`${photo(4)}\\n\\nSource: 4 coat`);
  });
  it('a picture pushed over one the doc captioned does not take its caption', () => {
    const merge = computeMergedTarget(next, base, replaced);
    expect(merge.failedHunks).toHaveLength(1);
    expect(merge.target).toBe(next);
  });
  it('a caption under another picture of the row still lands beside a replaced one in another row', () => {
    const merge = computeMergedTarget(base.replace('![p4.png](assets/p4.png)', '![q9.png](assets/q9.png)'), base, base.replace(photo(2), `${photo(2)}\\n\\nUnder 2`));
    expect(merge.failedHunks).toEqual([]);
    expect(merge.target).toContain(`${photo(2)}\\n\\nUnder 2`);
    expect(merge.target).toContain('![q9.png](assets/q9.png)');
  });
});
