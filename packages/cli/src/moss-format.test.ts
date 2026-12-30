// Moss's comment markers (moss-format.ts): read and written as moss's own import reads them, where any closing marker
// closes every open id and a block's markers sit on lines of their own.
import { describe, expect, it } from 'vitest';
import { editMarkers, markerRanges, markerTokens, parseMoss, renderMoss } from './moss-format.ts';

describe('moss comment markers @p:agt-2', () => {
  it('marks a range inside another as flat runs that keep both whole', () => {
    const text = '# Coat\n\nThe %%m:c1:start%%collar on the blue coat%%m:c1:end%% is wide.\n';
    const clean = parseMoss(text).clean;
    const from = clean.indexOf('blue coat');
    const out = editMarkers(text, [{ id: 'h2', from, to: from + 'blue coat'.length, block: false }]);
    expect(out).toBe('# Coat\n\nThe %%m:c1:start%%collar on the %%m:c1:end%%%%m:c1,h2:start%%blue coat%%m:c1,h2:end%% is wide.\n');
    const ranges = markerRanges(markerTokens(out).tokens);
    const words = (id: string) => ranges.filter((r) => r.id === id).map((r) => parseMoss(out).clean.slice(r.from, r.to)).join('');
    expect(words('c1')).toBe('collar on the blue coat');
    expect(words('h2')).toBe('blue coat');
  });

  it('reads a marked export whose first line is a heading as body, not a title', () => {
    const marked = '%%m:h1:start%%# Shoes%%m:h1:end%%\n\nText.\n';
    const parsed = markerTokens(marked, false);
    expect(parsed.clean).toBe('# Shoes\n\nText.\n');
    expect(markerRanges(parsed.tokens)).toEqual([{ id: 'h1', from: 0, to: 7, block: false }]);
  });

  it('keeps a block comment on lines of its own, and the clean body as the doc has it', () => {
    const text = '# Coat\n\nBefore.\n\n%%m:p1:start%%\n![Boots](assets/boots.png)\n%%m:p1:end%%\n\nAfter.\n';
    const note = parseMoss(text);
    expect(note.clean).toBe('Before.\n\n![Boots](assets/boots.png)\n\nAfter.\n');
    expect(renderMoss(note.clean, 'Coat', note.markers)).toBe(text);
    expect(editMarkers(text, [])).toBe(text);
    const ranges = markerRanges(markerTokens(text).tokens);
    expect(ranges).toEqual([{ id: 'p1', from: 9, to: 35, block: true }]);
    expect(editMarkers(text, [], new Set(['p1']))).toBe('# Coat\n\n' + note.clean);
  });
});
