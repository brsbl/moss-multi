// @vitest-environment jsdom
// A Sheet's look reads paint, not `:has()` (docs/design/sheet-page.md): WebKit re-checks a has-rule on every insert in
// any note, so a 10,000-line paste into an ordinary note held the tab for seconds. paint.ts marks the rows and cells
// sheet.css needs instead.
// @p:col-1
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SHEET_COLUMNS_ATTR, SHEET_EMPTY_ATTR, SHEET_GAP_ATTR, SHEET_HEADER_ROW_ATTR, SHEET_TITLE_ATTR,
} from '@moss-multi/protocol/dom-contract';
import { paintTable, type Painted } from './paint.ts';

const css = readFileSync(join(import.meta.dirname, 'sheet.css'), 'utf8');

/** A table as moss renders one: header cells first, each cell's blocks inside it. */
function table(rows: string[][]): HTMLTableElement {
  const element = document.createElement('table');
  rows.forEach((cells, index) => {
    const row = document.createElement('tr');
    for (const html of cells) {
      const cell = document.createElement(index === 0 ? 'th' : 'td');
      cell.className = index === 0 ? 'moss-table-cell-header' : 'moss-table-cell';
      cell.innerHTML = html;
      row.appendChild(cell);
    }
    element.appendChild(row);
  });
  document.body.replaceChildren(element);
  return element;
}

const EMPTY = '<p><br></p>';
/** moss's picture: the decorator's own element, holding its view. */
const PICTURE = '<p><br></p><div><div data-block-decorator-key="7"><img></div></div><p><span>Caption</span></p>';

describe('a Sheet without has-rules @p:col-1', () => {
  it('sheet.css has no :has()', () => {
    expect(css).not.toMatch(/:has\(/);
    for (const attribute of [SHEET_HEADER_ROW_ATTR, SHEET_COLUMNS_ATTR, SHEET_EMPTY_ATTR, SHEET_GAP_ATTR]) expect(css).toContain(`[${attribute}`);
  });

  it('marks the title row, each row\'s columns up to 12, empty cells and the empty line above a picture', () => {
    const element = table([['<p>Shapes</p>', '<p>Fabrics</p>'], [PICTURE, EMPTY], ['<p><span>Note</span></p>', EMPTY]]);
    paintTable(element, new WeakMap() as Painted);
    const [header, first, second] = Array.from(element.rows);
    expect(header!.hasAttribute(SHEET_HEADER_ROW_ATTR)).toBe(true);
    expect([first, second].map((row) => row!.hasAttribute(SHEET_HEADER_ROW_ATTR))).toEqual([false, false]);
    expect(Array.from(element.rows, (row) => row.getAttribute(SHEET_COLUMNS_ATTR))).toEqual(['2', '2', '2']);
    expect(Array.from(element.querySelectorAll(`[${SHEET_EMPTY_ATTR}]`))).toEqual([first!.cells[1], second!.cells[1]]);
    expect(Array.from(element.querySelectorAll(`[${SHEET_GAP_ATTR}]`))).toEqual([first!.cells[0]!.firstElementChild]);
    expect(first!.cells[1]!.getAttribute(SHEET_TITLE_ATTR)).toBe('Fabrics');
  });

  it('a row past 12 columns has no count, as its gaps are not spread', () => {
    const element = table([Array.from({ length: 13 }, (_, index) => `<p>${index}</p>`), Array.from({ length: 13 }, () => EMPTY)]);
    paintTable(element, new WeakMap() as Painted);
    expect(Array.from(element.rows, (row) => row.hasAttribute(SHEET_COLUMNS_ATTR))).toEqual([false, false]);
  });

  it('a repaint follows what she typed and where a picture went, in a row painted before', () => {
    const element = table([['<p>Shapes</p>'], [EMPTY]]);
    const painted: Painted = new WeakMap();
    paintTable(element, painted);
    const cell = element.rows[1]!.cells[0]!;
    expect(cell.hasAttribute(SHEET_EMPTY_ATTR)).toBe(true);
    cell.innerHTML = '<p><span>Wool</span></p>';
    paintTable(element, painted);
    expect(cell.hasAttribute(SHEET_EMPTY_ATTR)).toBe(false);
    cell.innerHTML = PICTURE;
    paintTable(element, painted);
    expect(cell.firstElementChild!.hasAttribute(SHEET_GAP_ATTR)).toBe(true);
    cell.lastElementChild!.remove();
    cell.lastElementChild!.remove();
    paintTable(element, painted);
    expect(cell.firstElementChild!.hasAttribute(SHEET_GAP_ATTR)).toBe(false);
    expect(cell.hasAttribute(SHEET_EMPTY_ATTR)).toBe(true);
  });
});
