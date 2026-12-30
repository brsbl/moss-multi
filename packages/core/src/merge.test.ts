// T7.2: the push's three-way text merge never consumes concurrent human work. A pushed hunk whose base region the
// human changed is returned as failed and the human's text stays; every failed hunk is reported, however long; and
// non-ASCII text never throws. @p:agt-1 @p:tech-5
import { describe, expect, it } from 'vitest';
import { doubling, expectLinearTime } from '../../../scripts/lib/linear-time.mjs';
import { computeMergedTarget } from './merge.ts';

describe('computeMergedTarget keeps concurrent human edits @p:agt-1', () => {
  it('refuses a deletion over text the human typed into, and keeps the human\'s text', () => {
    const base = 'The quick brown fox.\n\nThe rest stays.';
    const current = 'The quick red brown fox.\n\nThe rest stays.';
    const next = 'The fox.\n\nThe rest stays.';
    const merge = computeMergedTarget(current, base, next);
    expect(merge.target).toBe(current);
    expect(merge.failedHunks).toHaveLength(1);
  });

  it('refuses a rewrite of a sentence the human also rewrote, and lands the agent\'s other edit', () => {
    const base = 'We are planting beans peas and squash this spring.\n\nWater at dawn.\n\nHarvest in autumn.';
    const current = base.replace('planting beans peas and squash', 'sowing only tomatoes and basil!');
    const next = base.replace('We are planting beans peas and squash this spring.', 'This spring the plan is beans first.').replace('Harvest in autumn.', 'Harvest in late autumn.');
    const merge = computeMergedTarget(current, base, next);
    expect(merge.target).toContain('sowing only tomatoes and basil!');
    expect(merge.target).toContain('Harvest in late autumn.');
    expect(merge.target).toContain('Water at dawn.');
    expect(merge.failedHunks).toHaveLength(1);
  });

  it('never places a hunk in an untouched paragraph when the human rewrote the one it edits', () => {
    const base = 'Alpha paragraph one has some words.\n\nBeta paragraph two has other words too.';
    const current = 'ONE HAS SOME DIFFERENT WORDS ENTIRELY NOW.\n\nBeta paragraph two has other words too.';
    const next = 'Alpha paragraph one has some new words.\n\nBeta paragraph two has other words too.';
    const merge = computeMergedTarget(current, base, next);
    expect(merge.target).toBe(current);
    expect(merge.failedHunks.length).toBeGreaterThan(0);
  });

  it('reports a long failed hunk, and only that one, when another long hunk lands', () => {
    const first = 'This first sentence is long enough that its replacement spans far more than thirty two characters.';
    const second = 'The second sentence is also long, so that any patch over it is split into several internal pieces.';
    const base = `${first}\n\n${second}\n\nTail.`;
    const current = base.replace('also long', 'also very long indeed');
    const next = base
      .replace(first, 'A rewritten first sentence, which differs from the original in nearly every single word.')
      .replace(second, 'A rewritten second sentence, which a person was editing while the agent pushed this file.');
    const merge = computeMergedTarget(current, base, next);
    expect(merge.failedHunks).toHaveLength(1);
    expect(merge.failedHunks[0]).toContain('rewritten second sentence');
    expect(merge.target).toContain('A rewritten first sentence');
    expect(merge.target).toContain('also very long indeed');
  });

  it('merges non-overlapping edits in one paragraph and applies an edit both sides made once', () => {
    const base = 'Broad beans first, then peas, then squash.';
    const current = 'Broad beans first, then peas, then squash and basil.';
    const next = 'Fava beans first, then peas, then squash.';
    expect(computeMergedTarget(current, base, next)).toMatchObject({ target: 'Fava beans first, then peas, then squash and basil.', failedHunks: [] });
    expect(computeMergedTarget(next, base, next)).toMatchObject({ target: next, failedHunks: [] });
  });

  it('merges around accented and emoji text without throwing', () => {
    expect(computeMergedTarget('éabcdefghij', 'abcdefghij', 'abcdeFghij')).toMatchObject({ target: 'éabcdeFghij', failedHunks: [] });
    expect(computeMergedTarget('😀 café\n\nb', 'café\n\nb', 'café\n\nb 🌱')).toMatchObject({ target: '😀 café\n\nb 🌱', failedHunks: [] });
  });

  it('ignores a final newline the pushed file adds: typing at the end of the last paragraph stays in it', () => {
    const base = 'Water at dawn.\n\nHarvest in autumn.';
    const current = `${base} Pick squash`;
    expect(computeMergedTarget(current, base, 'Water at dawn.\n\nHarvest in late autumn.\n'))
      .toMatchObject({ target: 'Water at dawn.\n\nHarvest in late autumn. Pick squash', failedHunks: [] });
    expect(computeMergedTarget(current, base, 'Water at noon.\n\nHarvest in autumn.\n'))
      .toMatchObject({ target: 'Water at noon.\n\nHarvest in autumn. Pick squash', failedHunks: [] });
    expect(computeMergedTarget(base, base, `${base}\n`)).toMatchObject({ target: base, failedHunks: [], applied: 0 });
  });
});

describe('the degenerate guard holds a drifted merge to the doc as well as the base (B354) @p:agt-1', () => {
  const north = 'The first long paragraph describes the north beds, their soil, and the beans planted there in spring.';
  const note = 'Short note.';
  const south = 'The second long paragraph describes the south beds, their compost, and the squash that follows in summer.';
  const base = [north, note, south].join('\n\n');
  // The person deleted the north paragraph; the agent, from the older base, deletes the south one.
  const current = [note, south].join('\n\n');

  it('refuses complementary deletions that each pass against the base but together delete most of the doc', () => {
    const next = [north, note].join('\n\n');
    const alone = computeMergedTarget(base, base, next, { refuseDegenerate: true });
    expect(alone, 'against the base alone the push is no wipe').toMatchObject({ degenerate: false, target: next });
    const refused = computeMergedTarget(current, base, next, { refuseDegenerate: true });
    expect(refused).toMatchObject({ degenerate: true, target: current, drifted: true, failedHunks: [], applied: 0 });
    expect(refused.deletedRatio).toBeGreaterThan(0.6);
    expect(computeMergedTarget(current, base, next), 'forced, it merges').toMatchObject({ degenerate: false, target: note });
  });

  it('still lands a benign drifted push', () => {
    const next = base.replace('the squash that follows', 'the pumpkins that follow');
    expect(computeMergedTarget(current, base, next, { refuseDegenerate: true }))
      .toMatchObject({ degenerate: false, target: current.replace('the squash that follows', 'the pumpkins that follow'), failedHunks: [] });
  });
});

// A board of pictures is a table whose every row is one line: a note added under every picture changes every line by
// long insertions, too dense for one character diff of them all. Read as replacing them, the push would delete nearly the
// whole file and be refused; it is compared line by line instead, so it lands. A push that does delete most of a board
// is still refused.
describe('a note added under every picture of a board is no deletion @p:agt-1 @p:note-8', () => {
  const board = (rows: number, note: (id: string) => string) => ['---\npage: sheet\n---', '| Picture | Picture | Picture |', '| --- | --- | --- |',
    ...Array.from({ length: rows }, (_, r) => `| ${[0, 1, 2].map((c) => {
      const id = String(r * 3 + c + 1).padStart(2, '0');
      return `![p${id}.jpg](assets/p${id}.jpg)${note(id)}`;
    }).join(' | ')} |`)].join('\n');
  const NOTES = {
    short: (id: string) => `\\n\\nSource: shop.example/coat-${id}\\n\\nNote: warm wool, long`,
    long: (id: string) => `\\n\\nSource: https://shop.example.com/products/long-wool-coat-${id}?ref=board\\n\\nNote: warm wool, long cut, the collar she liked, dark brown buttons`,
  };
  const base = board(24, () => '');
  for (const [kind, note] of Object.entries(NOTES)) {
    it(`lands a ${kind} source and note under all 72 pictures in one push, drifted or not`, () => {
      const next = board(24, note);
      const landed = computeMergedTarget(base, base, next, { refuseDegenerate: true });
      expect(landed.degenerate).toBe(false);
      expect(landed.deletedRatio, 'nothing is deleted').toBe(0);
      expect(landed.target).toBe(next);
      // She adds a section meanwhile: both land.
      const current = `${base}\n\n## Shoes`;
      const merged = computeMergedTarget(current, base, next, { refuseDegenerate: true });
      expect(merged.degenerate).toBe(false);
      expect(merged.failedHunks).toEqual([]);
      expect(merged.target).toBe(`${next}\n\n## Shoes`);
    });
  }

  it('other writing keeps the character diff: the same change to every line of prose is one replacement, as before', () => {
    const prose = (note: boolean) => Array.from({ length: 24 }, (_, r) => [0, 1, 2].map((c) => {
      const id = String(r * 3 + c + 1).padStart(2, '0');
      return `Coat ${id} in wool${note ? `, source shop.example/coat-${id}, note warm, long` : ''}`;
    }).join('. ')).join('\n');
    const landed = computeMergedTarget(prose(false), prose(false), prose(true));
    expect(landed.deletedRatio, 'read as replacing the lines').toBeGreaterThan(0.9);
  });

  it('still refuses a push that deletes most of the board', () => {
    const refused = computeMergedTarget(base, base, board(3, () => ''), { refuseDegenerate: true });
    expect(refused.degenerate).toBe(true);
    expect(refused.target, 'the board stays').toBe(base);
  });
});

describe('computeMergedTarget runs in linear time on pushed text up to the 2 MB push cap @p:agt-1', () => {
  const CAP = 2 * 1024 * 1024;
  /** Adversarial pushes: runs of one character, which a backtracking regex rescans from every position. */
  const SHAPES: Record<string, (n: number) => { current: string; base: string; next: string }> = {
    'newlines before the end': (n) => {
      const base = `${'\n'.repeat(n - 1)}x`;
      return { base, current: `y${base}`, next: `${base}z` };
    },
    'carriage returns': (n) => {
      const base = `${'\r'.repeat(n - 1)}x`;
      return { base, current: `y${base}`, next: `${base}z` };
    },
    'one long line': (n) => {
      const base = 'a'.repeat(n);
      return { base, current: `y${base}`, next: `${base}z` };
    },
    'many short lines': (n) => {
      const base = 'a\n'.repeat(n / 2);
      return { base, current: `y${base}`, next: `${base}z` };
    },
  };
  for (const [name, shape] of Object.entries(SHAPES)) {
    it(`doubling the input at most roughly doubles the time (${name})`, async () => {
      await expectLinearTime({
        shape: name,
        sizes: doubling(32 * 1024, CAP),
        warmup: [16 * 1024],
        slack: 250,
        measure: (n) => {
          const { current, base, next } = shape(n);
          const start = Date.now();
          computeMergedTarget(current, base, next);
          const took = Date.now() - start;
          expect(took, `${n} chars`).toBeLessThan(5_000);
          return took;
        },
      });
    }, 120_000);
  }
});
