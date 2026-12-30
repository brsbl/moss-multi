// A comment's part of a picture (docs/design/comments.md §15): the one shape the server, clients, CLI and imports read.
import { describe, expect, it } from 'vitest';
import { AREA_MIN, coerceArea, coerceStoredArea, parseAreaArg, pictureKey, sameArea } from './picture-area.ts';

describe('picture areas', () => {
  it('rounds to four decimals and clamps a pointer\'s overshoot into the picture', () => {
    expect(coerceArea({ x: 0.123456, y: 0.5, w: 0.25, h: 0.1 })).toEqual({ x: 0.1235, y: 0.5, w: 0.25, h: 0.1 });
    expect(coerceArea({ x: -0.005, y: 0, w: 1.008, h: 1 })).toEqual({ x: 0, y: 0, w: 1, h: 1 });
  });

  it('refuses what is not an area: missing or non-numeric fields, too small, or well past the picture', () => {
    for (const value of [null, [], 'x', { x: 0, y: 0, w: 1 }, { x: '0', y: 0, w: 1, h: 1 }, { x: 0, y: 0, w: Number.NaN, h: 1 },
      { x: 0, y: 0, w: AREA_MIN / 3, h: 1 }, { x: 0.5, y: 0, w: 0.6, h: 1 }, { x: -0.5, y: 0, w: 0.2, h: 0.2 }, { x: 0, y: 0, w: -0.2, h: 0.2 }]) {
      expect(coerceArea(value), JSON.stringify(value)).toBeNull();
    }
    expect(coerceArea({ x: 0.2, y: 0.2, w: AREA_MIN, h: AREA_MIN }), 'the smallest area holds').not.toBeNull();
  });

  it('a stored area carries a well-formed picture key, and the key tells pictures apart', () => {
    const key = pictureKey('assets/site.png');
    expect(key).toMatch(/^p[0-9a-f]{16}$/);
    expect(pictureKey('assets/site.png')).toBe(key);
    expect(pictureKey('assets/site-2.png')).not.toBe(key);
    expect(pictureKey('')).toMatch(/^p[0-9a-f]{16}$/);
    expect(coerceStoredArea({ x: 0, y: 0, w: 1, h: 1, picture: key })).toEqual({ x: 0, y: 0, w: 1, h: 1, picture: key });
    expect(coerceStoredArea({ x: 0, y: 0, w: 1, h: 1, picture: 'assets/site.png' })).toBeNull();
    expect(coerceStoredArea({ x: 0, y: 0, w: 1, h: 1 })).toBeNull();
  });

  it('parses the CLI\'s x,y,w,h', () => {
    expect(parseAreaArg('0.1,0.2,0.3,0.4')).toEqual({ x: 0.1, y: 0.2, w: 0.3, h: 0.4 });
    expect(parseAreaArg(' 0 , .5 , 1 , 0.5 ')).toEqual({ x: 0, y: 0.5, w: 1, h: 0.5 });
    for (const text of ['', '0,0,1', '0,0,1,1,1', '-0.1,0,1,1', '0,0,1e0,1', 'a,b,c,d', '0.8,0,0.5,1']) expect(parseAreaArg(text), text).toBeNull();
  });

  it('tells the same part from a changed one; no part is only the same as no part', () => {
    const area = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };
    expect(sameArea(area, { ...area })).toBe(true);
    expect(sameArea(area, { ...area, picture: pictureKey('a.png') } as never), 'the picture key is not the part').toBe(true);
    for (const key of ['x', 'y', 'w', 'h'] as const) expect(sameArea(area, { ...area, [key]: area[key] + 0.0001 }), key).toBe(false);
    expect(sameArea(null, undefined)).toBe(true);
    expect(sameArea(area, null)).toBe(false);
  });
});
