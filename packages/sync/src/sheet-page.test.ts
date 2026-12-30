// A Sheet (docs/design/sheet-page.md) is an ordinary note with `page: sheet` and a table. Its column widths are the
// note's own, kept in the file as moss's `moss-table-column-widths` comment; an ordinary note's widths stay per viewer
// and its file never carries them. Agents get a Sheet back as they wrote it, through an import, an export and a push.
// @p:col-1 @p:note-8 @p:agt-1 @p:tech-5
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { landPush } from './push.ts';
import { bodyState, reconcileBody } from './reconcile.ts';
import { exportDocMarkdown, importBody, seedSheetIntro } from './server-doc.ts';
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

  it('keeps each table\'s widths on a Sheet of several tables, and a push that changes one leaves the other', () => {
    const shoes = ['## Shoes', '', '<!-- moss-table-column-widths: 100, 300 -->', '| Shape | Fabric |', '| --- | --- |', '| Low | Suede |'].join('\n');
    const file = `${SHEET}${WIDTHS}\n${TABLE}\n\n${shoes}`;
    const live = docOf(file);
    expect(exported(live)).toBe(file);
    expect(([...sheetWidthsMap(live).values()] as number[]).sort((a, b) => a - b), 'one per column of each table').toEqual([100, 200, 300, 300, 400]);
    const next = exported(live).replace('100, 300', () => '200, 200');
    expect(landPush(live, NOTE, { base: exported(live), newText: next, force: false }, PUSH)).toMatchObject({ ok: true });
    expect(exported(live)).toBe(next);
    expect(([...sheetWidthsMap(live).values()] as number[]).sort((a, b) => a - b), 'the first table keeps its widths').toEqual([200, 200, 200, 300, 400]);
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

// moss's drop leaves a cell's empty line before the picture ("| \\n![a](…) |"), which the file cannot say back: an
// agent's edit next to it reuses the live cells it left alone, so it lands, and words someone types meanwhile in that
// empty line stay. As in an ordinary table.
describe('an agent edits a table of dropped pictures while someone types beside them @p:agt-1 @p:col-1', () => {
  const ROWS = ['| Picture | Type | Notes |', '| --- | --- | --- |', '| ![a.png](assets/a.png) | Serif | Like one. |', '| ![b.png](assets/b.png) | Sans | Wide and quiet. |'];
  type Json = { type: string; children?: Json[] } & Record<string, unknown>;
  const tableOf = (state: unknown): Json => ((state as { root: Json }).root.children!).find((node) => node.type === 'table')!;
  const cellAt = (state: unknown, row: number): Json => tableOf(state).children![row]!.children![0]!;
  const EMPTY = { type: 'paragraph', children: [], direction: null, format: '', indent: 0, version: 1, textFormat: 0, textStyle: '' };
  /** Both pictures as moss's drop leaves them, after an empty line. */
  function dropped(head: string): Y.Doc {
    const live = docOf(`${head}${ROWS.join('\n')}\n`);
    const state = bodyState(live);
    for (const row of [1, 2]) cellAt(state, row).children!.unshift({ ...EMPTY });
    reconcileBody(live, state, 'drop');
    return live;
  }
  const copyOf = (doc: Y.Doc): Y.Doc => {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
    return copy;
  };
  const edits = {
    'the picture\'s own cell': (file: string) => file.replace('![b.png](assets/b.png)', () => '![b.png](assets/b.png)\\n\\nUnder b'),
    'another cell of its row': (file: string) => file.replace('Wide and quiet.', () => 'Wide and loud.'),
    'another row': (file: string) => file.replace('Like one.', () => 'Like two.'),
  };
  for (const [kind, head] of [['a Sheet', `${SHEET}${WIDTHS}\n`], ['an ordinary table', '']] as const) {
    for (const [where, edit] of Object.entries(edits)) {
      it(`on ${kind}, words in ${where} land, and words typed meanwhile in the empty line stay`, () => {
        const live = dropped(head);
        const base = exported(live);
        expect(base, 'the export keeps the empty line').toContain('| \\n![b.png](assets/b.png) |');
        // Ben types in the empty line before b's picture, unseen by the push.
        const ben = copyOf(live);
        const typed = bodyState(ben);
        cellAt(typed, 2).children![0]!.children = [{ type: 'text', text: 'Typed', detail: 0, format: 0, mode: 'normal', style: '', version: 1 }];
        reconcileBody(ben, typed, 'typing');
        const next = edit(base);
        expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true, changed: true });
        expect(exported(live), 'the push lands as written').toBe(next);
        Y.applyUpdate(live, Y.encodeStateAsUpdate(ben));
        Y.applyUpdate(ben, Y.encodeStateAsUpdate(live));
        const merged = exported(live);
        expect(merged, 'Ben\'s words stay, before the picture').toContain('| Typed\\n\\n![b.png](assets/b.png)');
        expect(merged, 'and the agent\'s with them').toBe(next.replace('| \\n![b.png]', () => '| Typed\\n\\n![b.png]'));
        expect(exported(ben), 'both see the same').toBe(merged);
      });
    }
  }

  for (const [kind, head] of [['a Sheet', `${SHEET}${WIDTHS}\n`], ['an ordinary table', '']] as const) {
    it(`on ${kind}, captions under the pictures and a new row in one push land, and words typed meanwhile stay`, () => {
      const live = dropped(head);
      const base = exported(live);
      const ben = copyOf(live);
      const typed = bodyState(ben);
      cellAt(typed, 2).children![0]!.children = [{ type: 'text', text: 'Typed', detail: 0, format: 0, mode: 'normal', style: '', version: 1 }];
      reconcileBody(ben, typed, 'typing');
      const next = base
        .replace('![a.png](assets/a.png)', () => '![a.png](assets/a.png)\\n\\nUnder a')
        .replace('![b.png](assets/b.png)', () => '![b.png](assets/b.png)\\n\\nUnder b')
        .replace(/\n?$/, (end) => `\n| Belt | Linen | Added. |${end}`);
      expect(next).toContain('| Wide and quiet. |\n| Belt | Linen | Added. |');
      expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true, changed: true });
      expect(exported(live), 'the push lands as written').toBe(next);
      Y.applyUpdate(live, Y.encodeStateAsUpdate(ben));
      Y.applyUpdate(ben, Y.encodeStateAsUpdate(live));
      expect(exported(live), 'Ben\'s words stay, before the picture').toBe(next.replace('| \\n![b.png]', () => '| Typed\\n\\n![b.png]'));
      expect(exported(ben), 'both see the same').toBe(exported(live));
    });
  }

  it('on a Sheet with an empty intro line and a second section, a caption under every picture lands, two pictures in one cell too', () => {
    const coats = ['| Picture | Type | Notes |', '| --- | --- | --- |', '| ![a.png](assets/a.png)\\n\\n![c.png](assets/c.png) | Serif | Like one. |', '| ![b.png](assets/b.png) | Sans | Wide and quiet. |'];
    const shoes = ['| Picture | Notes |', '| --- | --- |', '| ![d.png](assets/d.png) | Boots. |'];
    const live = docOf(`${SHEET}Intro\n\n${coats.join('\n')}\n\n## Shoes\n\n${shoes.join('\n')}\n`);
    // As the board is in the editor: the intro line not yet written, and moss's empty line before each picture.
    const state = bodyState(live);
    const { root } = state as unknown as { root: Json };
    root.children![0] = { ...EMPTY };
    for (const table of root.children!.filter((block) => block.type === 'table')) {
      for (const row of table.children!.slice(1)) {
        const cell = row.children![0]!;
        cell.children = cell.children!.flatMap((block) => [{ ...EMPTY }, block]);
      }
    }
    reconcileBody(live, state, 'drop');
    const base = exported(live);
    expect(base, 'the export keeps the empty lines').toContain('| \\n![a.png](assets/a.png)\\n\\n![c.png](assets/c.png) |');
    const ben = copyOf(live);
    const typed = bodyState(ben);
    cellAt(typed, 2).children![0]!.children = [{ type: 'text', text: 'Typed', detail: 0, format: 0, mode: 'normal', style: '', version: 1 }];
    reconcileBody(ben, typed, 'typing');
    const next = base.replace(/!\[([abc])\.png\]\(assets\/[abc]\.png\)/g, (picture, name: string) => `${picture}\\n\\nSource: shop.example/${name}\\n\\nNote: wool`);
    expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true, changed: true });
    expect(exported(live), 'the push lands as written').toBe(next);
    Y.applyUpdate(live, Y.encodeStateAsUpdate(ben));
    Y.applyUpdate(ben, Y.encodeStateAsUpdate(live));
    expect(exported(live), 'Ben\'s words stay, before the picture').toBe(next.replace('| \\n![b.png]', () => '| Typed\\n\\n![b.png]'));
    expect(exported(ben), 'both see the same').toBe(exported(live));
  });

  const BELT = '| Belt | Linen | Added. |';
  const rowEdits = {
    'a row inserted between the two picture rows, with a caption under the second picture': (file: string) => file
      .replace('| Like one. |\n', () => `| Like one. |\n${BELT}\n`)
      .replace('![b.png](assets/b.png)', () => '![b.png](assets/b.png)\\n\\nUnder b'),
    'the first picture row removed': (file: string) => file.replace(/^\| \\n!\[a\.png\][^\n]*\n/m, () => ''),
  };
  for (const [change, edit] of Object.entries(rowEdits)) {
    it(`on a Sheet, ${change}, lands, and words typed meanwhile in the other picture's empty line stay`, () => {
      const live = dropped(`${SHEET}${WIDTHS}\n`);
      const base = exported(live);
      const ben = copyOf(live);
      const typed = bodyState(ben);
      cellAt(typed, 2).children![0]!.children = [{ type: 'text', text: 'Typed', detail: 0, format: 0, mode: 'normal', style: '', version: 1 }];
      reconcileBody(ben, typed, 'typing');
      const next = edit(base);
      expect(next, 'the change is made').not.toBe(base);
      expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true, changed: true });
      expect(exported(live), 'the push lands as written').toBe(next);
      Y.applyUpdate(live, Y.encodeStateAsUpdate(ben));
      Y.applyUpdate(ben, Y.encodeStateAsUpdate(live));
      expect(exported(live), 'Ben\'s words stay, before the picture').toBe(next.replace('| \\n![b.png]', () => '| Typed\\n\\n![b.png]'));
      expect(exported(ben), 'both see the same').toBe(exported(live));
    });
  }

  it('still refuses a push that writes a cell the way moss would not store it', () => {
    const live = dropped(`${SHEET}${WIDTHS}\n`);
    const base = exported(live);
    const before = exported(live);
    expect(() => landPush(live, NOTE, { base, newText: base.replace('![b.png](assets/b.png)', () => '![b.png](assets/b.png)\\nUnder b'), force: false }, PUSH)).toThrow(/would be stored differently/);
    expect(exported(live), 'nothing changed').toBe(before);
  });
});

describe('an agent changing one Sheet width @p:agt-1 @p:tech-5', () => {
  it('leaves a column whose width was only inferred as it showed, through a reload', () => {
    const live = docOf(`${SHEET}${WIDTHS}\n${TABLE}`);
    const map = sheetWidthsMap(live);
    // The third column has no width of its own (added since, say): it shows the others' average.
    const third = [...map.keys()].find((id) => map.get(id) === 300)!;
    map.delete(third);
    const base = exported(live);
    expect(base).toContain('<!-- moss-table-column-widths: 400, 200, 300 -->');
    const next = base.replace('400, 200, 300', () => '100, 200, 300');
    expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true });
    expect(exported(live), 'the third keeps its width').toBe(next);
    expect(exported(docOf(exported(live))), 'and a reload reads the same').toBe(next);
  });

  it('lands a width one pixel off what it was, as written', () => {
    const live = docOf(`${SHEET}${WIDTHS}\n${TABLE}`);
    const base = exported(live);
    const next = base.replace('400, 200, 300', () => '400, 200, 301').replace('| Serif |', () => '| Sans |');
    expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true });
    expect(exported(live), 'saved as 301, not left at 300').toBe(next);
    expect(exported(docOf(exported(live))), 'and a reload reads the same').toBe(next);
  });
});

describe('a new Sheet @p:note-8', () => {
  const firstBlock = (doc: Y.Doc) => (doc.get('root', Y.XmlText).toDelta() as { insert: Y.XmlText }[])[0]?.insert.getAttribute('__type');

  it('opens with an empty line above its table, for an intro', () => {
    const live = docOf(`${SHEET}${TABLE}`);
    expect(seedSheetIntro(live)).toBe(true);
    expect(firstBlock(live)).toBe('paragraph');
    expect(exported(live), 'the file says the empty line as an empty line').toBe(`${SHEET}\n${TABLE}`);
  });

  it('adds nothing to a Sheet that opens with words, or to an ordinary note', () => {
    const words = docOf(`${SHEET}Words first.\n\n${TABLE}`);
    expect(seedSheetIntro(words)).toBe(false);
    const plain = docOf(TABLE);
    expect(seedSheetIntro(plain)).toBe(false);
    expect(firstBlock(plain)).toBe('table');
  });
});
