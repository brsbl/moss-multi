// A comment on part of a picture (docs/design/comments.md §15): the existing block comment on the picture, plus one
// field on its root record, `area`, the part it covers in 0 to 1 of the picture from its top-left, and `picture`, a
// key of the picture's source when the area was drawn. Only the DocDO writes it, with the rest of the record; this
// module is the one shape every side reads, so a client, the server, the CLI and an import agree on what an area is.

/** The part of a picture a comment covers, in 0 to 1 of its width and height from the top-left. */
export interface PictureArea {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** An area as the record stores it: the part, and the key of the picture's source it was drawn on. */
export interface StoredArea extends PictureArea {
  picture: string;
}

/** Areas are kept to four decimals: a tenth of a pixel on a 1,000-pixel picture, and a small record. */
const PLACES = 1e4;
/** The smallest side an area may have, so a tap is a whole-picture comment and a dragged sliver still holds. */
export const AREA_MIN = 1 / PLACES;
/** How far a value may stray past 0 or 1 from a pointer's rounding before it is refused rather than clamped. */
const SLACK = 0.01;

const round = (value: number) => Math.round(value * PLACES) / PLACES;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/**
 * The area `value` names, rounded to four decimals and clamped into the picture, or null when it is not one: a field
 * missing or not a number, a side below AREA_MIN, or an edge past the picture by more than a pointer's rounding.
 */
export function coerceArea(value: unknown): PictureArea | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { x, y, w, h } = value as Record<string, unknown>;
  if (!finite(x) || !finite(y) || !finite(w) || !finite(h)) return null;
  if (x < -SLACK || y < -SLACK || x + w > 1 + SLACK || y + h > 1 + SLACK) return null;
  const left = Math.min(Math.max(round(x), 0), 1);
  const top = Math.min(Math.max(round(y), 0), 1);
  const right = Math.min(Math.max(round(x + w), 0), 1);
  const bottom = Math.min(Math.max(round(y + h), 0), 1);
  const width = round(right - left);
  const height = round(bottom - top);
  if (width < AREA_MIN || height < AREA_MIN) return null;
  return { x: left, y: top, w: width, h: height };
}

/** Whether two areas, as coerceArea leaves them, are the same part; null for "no part" (the whole picture). */
export function sameArea(a: PictureArea | null | undefined, b: PictureArea | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/** A stored area as read from a record or a sidecar, or null when it is not one. */
export function coerceStoredArea(value: unknown): StoredArea | null {
  const area = coerceArea(value);
  const picture = (value as { picture?: unknown } | null)?.picture;
  return area && typeof picture === 'string' && PICTURE_KEY.test(picture) ? { ...area, picture } : null;
}

const PICTURE_KEY = /^p[0-9a-f]{16}$/;

/**
 * A short key of a picture's source: two 32-bit FNV-1a passes over its UTF-16 units. It tells a replaced picture from
 * the one an area was drawn on; it is never used to find a picture.
 */
export function pictureKey(src: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ src.length;
  for (let i = 0; i < src.length; i += 1) {
    const unit = src.charCodeAt(i);
    a = Math.imul(a ^ unit, 0x01000193) >>> 0;
    b = Math.imul(b ^ unit ^ (a >>> 7), 0x5bd1e995) >>> 0;
  }
  return `p${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}`;
}

/** `x,y,w,h` as the CLI takes it, each in 0 to 1. */
export function parseAreaArg(text: string): PictureArea | null {
  const parts = text.split(',').map((part) => part.trim());
  if (parts.length !== 4 || parts.some((part) => !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(part))) return null;
  const [x, y, w, h] = parts.map(Number) as [number, number, number, number];
  return coerceArea({ x, y, w, h });
}
