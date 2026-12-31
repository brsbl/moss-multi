import { describe, expect, it } from 'vitest';
import { remapRanges, renderMarkers, splitMarkers } from './moss-markers.ts';

const all = () => true;

describe('moss markers', () => {
  it('takes inline markers out and names each range on the clean text', () => {
    const { clean, ranges } = splitMarkers('One %%m:a:start%%two%%m:a:end%% three.', all);
    expect(clean).toBe('One two three.');
    expect(ranges).toEqual([{ id: 'a', from: 4, to: 7, block: false }]);
  });

  it('reads a block marker on lines of its own and puts it back the same', () => {
    const text = 'Before\n\n%%m:p:start%%\n![pic](assets/a.png)\n%%m:p:end%%\n\nAfter';
    const { clean, ranges } = splitMarkers(text, all);
    expect(clean).toBe('Before\n\n![pic](assets/a.png)\n\nAfter');
    expect(ranges).toEqual([{ id: 'p', from: 8, to: 28, block: true }]);
    expect(renderMarkers(clean, ranges)).toBe(text);
  });

  it('closes every open id at any closing marker, as moss does', () => {
    const { ranges } = splitMarkers('%%m:a:start%%x %%m:b:start%%y%%m:b:end%% z', all);
    expect(ranges.map((r) => [r.id, r.from, r.to])).toEqual([['a', 0, 3], ['b', 2, 3]]);
  });

  it('leaves markers in the frontmatter as text', () => {
    const text = '---\ntitle: "%%m:a:start%%x%%m:a:end%%"\n---\nBody';
    expect(splitMarkers(text, all)).toEqual({ clean: text, ranges: [] });
  });

  it('renders overlapping ranges as runs moss reads back whole', () => {
    const clean = 'abcdefgh';
    const ranges = [{ id: 'a', from: 0, to: 5, block: false }, { id: 'b', from: 3, to: 8, block: false }];
    const marked = renderMarkers(clean, ranges);
    expect(marked).toBe('%%m:a:start%%abc%%m:a:end%%%%m:a,b:start%%de%%m:a,b:end%%%%m:b:start%%fgh%%m:b:end%%');
    const back = splitMarkers(marked, all);
    expect(back.clean).toBe(clean);
    const cover = (id: string) => back.ranges.filter((r) => r.id === id).map((r) => clean.slice(r.from, r.to)).join('');
    expect([cover('a'), cover('b')]).toEqual(['abcde', 'defgh']);
  });

  it('keeps marker-shaped text in fenced code, code spans, and for ids the file does not name', () => {
    const text = 'A `%%m:a:start%%x%%m:a:end%%` span.\n\n```\n%%m:a:start%%code%%m:a:end%%\n```\n\nAn %%m:zz:start%%unnamed%%m:zz:end%% one, %%m:a:start%%named%%m:a:end%%.';
    const { clean, ranges } = splitMarkers(text, (id) => id === 'a');
    expect(clean).toBe(text.replace('%%m:a:start%%named%%m:a:end%%', 'named'));
    expect(ranges.map((r) => clean.slice(r.from, r.to))).toEqual(['named']);
  });

  it('drops a range whose words or picture changed by even one letter, and keeps words typed beside it out', () => {
    const at = (text: string, words: string) => ({ id: 'x', from: text.indexOf(words), to: text.indexOf(words) + words.length, block: false });
    const pic = 'Before\n\n![pic](assets/a.png)\n\nAfter';
    expect(remapRanges([at(pic, '![pic](assets/a.png)')], pic, pic.replace('a.png', 'b.png'))).toEqual([]);
    expect(remapRanges([at('The cat sat.', 'cat')], 'The cat sat.', 'The car sat.')).toEqual([]);
    const typed = 'The big cat sat.';
    const moved = remapRanges([at('The cat sat.', 'cat')], 'The cat sat.', typed);
    expect(moved.map((r) => typed.slice(r.from, r.to))).toEqual(['cat']);
  });

  it('aligns a long rewrite within its budget', () => {
    const words = (seed: number) => Array.from({ length: 2_000 }, (_, i) => `w${(i * seed) % 997}`).join(' ');
    const from = words(7);
    const to = words(13);
    const started = performance.now();
    remapRanges([{ id: 'x', from: 100, to: 200, block: false }], from, to);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('carries a range onto the text the push landed, and drops one whose words are all gone', () => {
    const ranges = [{ id: 'a', from: 6, to: 11, block: false }, { id: 'b', from: 12, to: 17, block: false }];
    const moved = remapRanges(ranges, 'Hello world, again', 'Hi there. Hello world!');
    expect(moved.map((r) => [r.id, 'Hi there. Hello world!'.slice(r.from, r.to)])).toEqual([['a', 'world']]);
  });
});
