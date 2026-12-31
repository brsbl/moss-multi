// The picture a block comment is on (docs/design/comments.md §15), read the same way by the DocDO, the client's paint
// and its comment list: a block comment's start names the decorator's one embed, and an ImageNode's fields are that
// XmlElement's attributes as @lexical/yjs writes them (`__type`, `__src`, `__altText`).
import * as Y from 'yjs';
import type { Anchor } from './anchor-frame.ts';
import { fromBase64 } from './tree-anchor.ts';

export interface PictureFields {
  src: string;
  alt: string;
}

/** A picture decorator's source and alt text, or null for any other type. */
export function pictureOf(type: unknown): PictureFields | null {
  return type instanceof Y.XmlElement ? fields((key) => type.getAttribute(key)) : null;
}

/** As pictureOf, for a picture deleted in the transaction being read. */
function removedPictureOf(type: unknown): PictureFields | null {
  return type instanceof Y.XmlElement ? fields((key) => removedAttribute(type, key)) : null;
}

function fields(field: (key: string) => unknown): PictureFields | null {
  if (field('__type') !== 'image') return null;
  const src = field('__src');
  const alt = field('__altText');
  return typeof src === 'string' ? { src, alt: typeof alt === 'string' ? alt : '' } : null;
}

/**
 * An attribute of a type deleted in the transaction being read: getAttribute reads a deleted one as absent, but until
 * garbage collection its item still holds the value.
 */
function removedAttribute(type: Y.XmlElement, key: string): unknown {
  const item = type._map.get(key);
  if (!item || item.content instanceof Y.ContentDeleted) return undefined;
  const values = item.content.getContent();
  return values[values.length - 1];
}

function itemNamed(doc: Y.Doc, position: string, deleted = false): Y.Item | null {
  let id: Y.ID | null;
  try {
    id = position ? Y.decodeRelativePosition(fromBase64(position)).item : null;
  } catch {
    return null;
  }
  if (!id || id.clock >= Y.getState(doc.store, id.client)) return null;
  const item = Y.getItem(doc.store, id);
  return item instanceof Y.Item && (deleted || !item.deleted) ? item : null;
}

/**
 * The picture a block comment's start names, live or deleted in the transaction being read (before garbage
 * collection): what a removal took, for a comment it detached to follow (comments.md §15).
 */
export function pictureRemoved(doc: Y.Doc, position: string): PictureFields | null {
  const item = itemNamed(doc, position, true);
  return item && item.content instanceof Y.ContentType ? (item.deleted ? removedPictureOf : pictureOf)(item.content.type) : null;
}

/** The live picture decorator `position` names itself, or null. */
export function pictureItemAt(doc: Y.Doc, position: string): Y.Item | null {
  const item = itemNamed(doc, position);
  return item && item.content instanceof Y.ContentType && pictureOf(item.content.type) ? item : null;
}

/** The picture an anchored block comment is on, or null for any other anchor or a picture no longer there. */
export function pictureOn(doc: Y.Doc, anchor: Pick<Anchor, 'kind' | 'start'>): PictureFields | null {
  if (anchor.kind !== 'block') return null;
  const item = itemNamed(doc, anchor.start);
  return item && item.content instanceof Y.ContentType ? pictureOf(item.content.type) : null;
}

/**
 * Where the picture under a block anchor stands among the note's copies of it (comments.md §15): copy `copy` of
 * `copies` in document order, pictures with the same source; null when it is the only one, or not a picture. `seen`
 * indexes every picture by its source, filled by the first call of a listing and read by the others.
 */
export function pictureCopy(doc: Y.Doc, anchor: Pick<Anchor, 'kind' | 'start'>, seen = new Map<string, Y.Item[]>()): { copy: number; copies: number } | null {
  if (anchor.kind !== 'block') return null;
  const item = itemNamed(doc, anchor.start);
  const picture = item && item.content instanceof Y.ContentType ? pictureOf(item.content.type) : null;
  if (!item || !picture) return null;
  // The first call of a listing indexes every picture by its source in one walk; the others read the index.
  if (!seen.size) {
    const visit = (type: Y.AbstractType<unknown>): void => {
      for (let at = type._start; at; at = at.right) {
        if (at.deleted || !(at.content instanceof Y.ContentType)) continue;
        const src = pictureOf(at.content.type)?.src;
        if (src !== undefined) seen.set(src, [...(seen.get(src) ?? []), at]);
        visit(at.content.type);
      }
    };
    visit(doc.get('root', Y.XmlText) as unknown as Y.AbstractType<unknown>);
  }
  const copies = seen.get(picture.src) ?? [];
  const index = copies.indexOf(item);
  return copies.length > 1 && index >= 0 ? { copy: index + 1, copies: copies.length } : null;
}

/**
 * The live picture decorators whose source is `src` (any picture when it is empty), in document order, stopping at
 * the second: a create names one picture or none (the one search a block comment has, at create only).
 */
export function picturesWithSource(doc: Y.Doc, src: string): Y.Item[] {
  const out: Y.Item[] = [];
  const visit = (type: Y.AbstractType<unknown>): void => {
    for (let item = type._start; item && out.length < 2; item = item.right) {
      if (item.deleted || !(item.content instanceof Y.ContentType)) continue;
      const picture = pictureOf(item.content.type);
      if (picture && (src === '' || picture.src === src)) out.push(item);
      visit(item.content.type);
    }
  };
  visit(doc.get('root', Y.XmlText) as unknown as Y.AbstractType<unknown>);
  return out;
}
