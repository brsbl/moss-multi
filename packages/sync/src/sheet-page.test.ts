// A Sheet (docs/design/sheet-page.md) is an ordinary note with `page: sheet` and a table. Its column widths are the
// note's own, kept in the file as moss's `moss-table-column-widths` comment; an ordinary note's widths stay per viewer
// and its file never carries them. Agents get a Sheet back as they wrote it, through an import, an export and a push.
// @p:col-1 @p:note-8 @p:agt-1 @p:tech-5
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { landPush } from './push.ts';
import { exportDocMarkdown, importBody } from './server-doc.ts';
import { sheetWidthsMap } from './sheet-widths.ts';

const NOTE = 'note-1';
const PUSH = 'test-push';
const SHEET = '---\npage: sheet\n---\n';
const WIDTHS = '<!-- moss-table-column-widths: 400, 200, 300 -->';
const TABLE = ['| Picture | Type | Notes |', '| --- | --- | --- |', '|  | Serif | Like one huge serif line. |'].join('\n');

function docOf(file: string): Y.Doc {
  const doc = new Y.Doc();
  const fenced = file.startsWith('---\n');
  const end = fenced ? file.indexOf('\n---\n', 4) + 5 : 0;
  importBody(doc, file.slice(end), undefined, fenced ? file.slice(0, end) : undefined);
  return doc;
}

const exported = (doc: Y.Doc): string => exportDocMarkdown(doc, NOTE);

describe('Sheet page round trip @p:col-1 @p:agt-1', () => {
  it('keeps page: sheet and the shared widths through an import and an export', () => {
    const file = `${SHEET}${WIDTHS}\n${TABLE}`;
    expect(exported(docOf(file))).toBe(file);
  });

  it('drops the widths comment on an ordinary note, as before', () => {
    expect(exported(docOf(`${WIDTHS}\n${TABLE}`))).toBe(TABLE);
  });

  it('a push that adds widths to a Sheet lands them @p:tech-5', () => {
    const live = docOf(`${SHEET}${TABLE}`);
    const base = exported(live);
    const next = base.replace(TABLE, () => `${WIDTHS}\n${TABLE}`);
    expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true });
    expect(exported(live)).toBe(next);
  });

  it('a push that changes a Sheet widths and a cell lands both', () => {
    const live = docOf(`${SHEET}${WIDTHS}\n${TABLE}`);
    const base = exported(live);
    const next = base.replace('400, 200, 300', () => '100, 200, 300').replace('| Serif |', () => '| Sans |');
    expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true });
    expect(exported(live)).toBe(next);
  });

  it('a push that removes a Sheet\'s widths clears them, and its columns are equal again', () => {
    const live = docOf(`${SHEET}${WIDTHS}\n${TABLE}`);
    const base = exported(live);
    const next = base.replace(`${WIDTHS}\n`, () => '');
    expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true });
    expect(exported(live)).toBe(next);
    expect([...sheetWidthsMap(live).keys()]).toEqual([]);
  });

  it('keeps the widths beside the body, one per column', () => {
    const live = docOf(`${SHEET}${WIDTHS}\n${TABLE}`);
    expect([...sheetWidthsMap(live).values()].sort()).toEqual([200, 300, 400]);
  });

  it('a push that makes a note a Sheet keeps the widths it brings', () => {
    const live = docOf(TABLE);
    const base = exported(live);
    const next = `${SHEET}${WIDTHS}\n${TABLE}`;
    expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true });
    expect(exported(live)).toBe(next);
  });

  it('a widths comment pushed to an ordinary note is not kept', () => {
    const live = docOf(TABLE);
    const base = exported(live);
    const next = `${WIDTHS}\n${TABLE}`;
    try {
      landPush(live, NOTE, { base, newText: next, force: false }, PUSH);
    } catch {
      // Refused as a block moss would store differently: nothing changed.
    }
    expect(exported(live)).toBe(TABLE);
  });
});
