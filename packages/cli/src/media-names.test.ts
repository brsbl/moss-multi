// Which picture names a note's links hold: names with apostrophes, brackets and spaces, a title after the name, and
// a long line of links read in time linear in the line.
import { describe, expect, it } from 'vitest';
import { mediaRefs } from './workspace.ts';

const names = (text: string) => mediaRefs(text).map((ref) => ref.name);

describe('mediaRefs', () => {
  it('reads names with an apostrophe, a bracket without a space before it, and spaces before a title', () => {
    expect(names("![p](assets/Sam's photo.png)")).toEqual(["Sam's photo.png"]);
    expect(names('![p](assets/Screenshot(1) copy.png)')).toEqual(['Screenshot(1) copy.png']);
    expect(names('![p](assets/Screenshot (1).png)')).toEqual(['Screenshot (1).png']);
    expect(names('![p](assets/board shot.png "The board")')).toEqual(['board shot.png']);
    expect(names("![p](assets/board shot.png 'The board')")).toEqual(['board shot.png']);
    expect(names('![p](<assets/board shot.png> "The board")')).toEqual(['board shot.png']);
    expect(names('![p](assets/a%20b.png) and ![q](./assets/c.jpg)')).toEqual(['a b.png', 'c.jpg']);
  });

  it('marks the span of the name in the text', () => {
    const text = '![p](assets/board shot.png "The board")';
    const [ref] = mediaRefs(text);
    expect(text.slice(ref!.start, ref!.end)).toBe('board shot.png');
  });

  it('reads a long line of titled spaced names in time linear in the line', () => {
    const line = (count: number) => Array.from({ length: count }, (_, i) => `![p](assets/shot ${i}.png "Shot ${i}")`).join(' ');
    const time = (text: string) => {
      const from = performance.now();
      expect(mediaRefs(text)).toHaveLength(text.split('](').length - 1);
      return performance.now() - from;
    };
    time(line(500));
    const small = Math.max(time(line(2_000)), 1);
    const large = time(line(8_000));
    expect(large, `2,000 links took ${small.toFixed(1)} ms, 8,000 took ${large.toFixed(1)} ms`).toBeLessThan(small * 4 * 3);
  });
});
