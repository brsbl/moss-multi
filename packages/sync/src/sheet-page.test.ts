// A Sheet (docs/design/sheet-page.md) is an ordinary note with `page: sheet` and a table. Its column widths are the
// note's own, kept in the file as moss's `moss-table-column-widths` comment; an ordinary note's widths stay per viewer
// and its file never carries them. Agents get a Sheet back as they wrote it, through an import, an export and a push.
// @p:col-1 @p:note-8 @p:agt-1 @p:tech-5
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { landPush } from './push.ts';
import { bodyState, ReconcileRefused, reconcileBody } from './reconcile.ts';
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

  it('a push that removes a Sheet\'s only table takes its widths with it', () => {
    // Enough words stay that the push is no wholesale deletion.
    const live = docOf(`${SHEET}${WIDTHS}\n${TABLE}\n\n${'Words that stay after the table. '.repeat(20).trim()}`);
    const base = exported(live);
    const next = base.replace(`${WIDTHS}\n${TABLE}\n\n`, () => '');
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

  // A row is known by its photos: a photo whose file is in the table once before a push and once after marks its row as
  // the same row, whatever the push added, removed or captioned around it.
  const PHOTO = (id: string) => `![p${id}.png](assets/p${id}.png)`;
  /** A Sheet of photos as moss's drop leaves them, an empty line before each, `rows` rows of three. */
  function photos(rows: number): Y.Doc {
    const lines = Array.from({ length: rows }, (_, r) => `| ${[0, 1, 2].map((c) => PHOTO(String(r * 3 + c + 1).padStart(2, '0'))).join(' | ')} |`);
    const live = docOf(`${SHEET}| Coats | Shoes | Bags |\n| --- | --- | --- |\n${lines.join('\n')}\n`);
    const state = bodyState(live);
    for (const row of tableOf(state).children!.slice(1)) for (const cell of row.children!) cell.children!.unshift({ ...EMPTY });
    reconcileBody(live, state, 'drop');
    return live;
  }
  /** Ben, offline, types `text` on the empty line above the photo in body row `row`, column `column`. */
  function typedOffline(live: Y.Doc, row: number, column: number, text: string): Y.Doc {
    const ben = copyOf(live);
    const typed = bodyState(ben);
    tableOf(typed).children![row]!.children![column]!.children![0]!.children = [{ type: 'text', text, detail: 0, format: 0, mode: 'normal', style: '', version: 1 }];
    reconcileBody(ben, typed, 'typing');
    return ben;
  }
  const exchange = (a: Y.Doc, b: Y.Doc) => {
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  };
  const MIDDLE = '| Belt | Linen | Added. |';
  const withMiddle = (file: string) => file.replace(/\n(\| \\n!\[p04)/, (_all, row: string) => `\n${MIDDLE}\n${row}`);
  const caption = (file: string, id: string) => file.replace(PHOTO(id), () => `${PHOTO(id)}\\n\\nUnder ${id}`);

  it('words typed offline above photo five stay with it when the agent adds a middle row and captions photo four', () => {
    const live = photos(2);
    const base = exported(live);
    const ben = typedOffline(live, 2, 1, 'Warm wool');
    const next = caption(withMiddle(base), '04');
    expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true, changed: true });
    expect(exported(live), 'the push lands as written').toBe(next);
    exchange(live, ben);
    expect(exported(live), 'her words are above photo five, the new row has only its own').toBe(next.replace(`| \\n${PHOTO('05')}`, () => `| Warm wool\\n\\n${PHOTO('05')}`));
    expect(exported(ben)).toBe(exported(live));
  });

  it('a middle row and a caption under each of the three photos below it land in one push', () => {
    const live = photos(2);
    const base = exported(live);
    const next = ['04', '05', '06'].reduce(caption, withMiddle(base));
    expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true, changed: true });
    expect(exported(live)).toBe(next);
  });

  /** A seeded random source, so a failing case runs again from its seed. */
  const random = (seed: number) => {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const CASES = 150;
  // How many mixes lose offline typing in her own row, made anew where it moved (rows-in-use.ts holds a push back from
  // a row changed online): more fails.
  const LOST_TO_MOVE_ROWS = 1;
  const LOST_TO_MOVE_CELLS = 2;
  it(`${CASES} random mixes of an agent's row inserts, removals, moves, copies and captions with her offline typing: each caption lands with its own photo, or the push is refused and lands nothing`, () => {
    const tally = { landed: 0, refused: 0, typedKept: 0, typedGoneWithItsRow: 0, typedLostToMove: 0, typedKeptWhereItWas: 0 };
    for (let seed = 1; seed <= CASES; seed++) {
      const rand = random(seed);
      const below = (n: number) => Math.floor(rand() * n);
      const live = photos(5);
      const base = exported(live);
      const row = 1 + below(5);
      const column = below(3);
      const typedId = String((row - 1) * 3 + column + 1).padStart(2, '0');
      const ben = typedOffline(live, row, column, `Typed ${typedId}`);
      const lines = base.split('\n');
      const first = lines.findIndex((line) => line.startsWith('| ---')) + 1;
      let body = lines.slice(first);
      const ops: string[] = [];
      let removedTyped = false;
      for (let n = 1 + below(4); n > 0; n--) {
        // A copied row is refused, as the file cannot say which copy is the old row: rarer, so most mixes still land.
        const kind = (['insert', 'insert', 'remove', 'remove', 'move', 'move', 'caption', 'caption', 'caption', 'caption', 'copy'] as const)[below(11)]!;
        if (kind === 'insert') {
          const at = below(body.length + 1);
          body.splice(at, 0, `| Belt ${n} | Linen | Added. |`);
          ops.push(`insert@${at}`);
        } else if (kind === 'remove' && body.length > 1) {
          const at = below(body.length);
          removedTyped ||= body[at]!.includes(PHOTO(typedId));
          body.splice(at, 1);
          ops.push(`remove@${at}`);
        } else if (kind === 'move' && body.length > 1) {
          const from = below(body.length);
          const [line] = body.splice(from, 1);
          const to = below(body.length + 1);
          body.splice(to, 0, line!);
          ops.push(`move${from}>${to}`);
        } else if (kind === 'copy') {
          const from = below(body.length);
          const to = below(body.length + 1);
          body.splice(to, 0, body[from]!);
          ops.push(`copy${from}>${to}`);
        } else if (kind === 'caption') {
          const ids = body.flatMap((line) => [...line.matchAll(/!\[p(\d+)\.png\]/g)].map((match) => match[1]!))
            .filter((id) => !body.some((line) => line.includes(`${PHOTO(id)}\\n\\nUnder`)));
          for (let k = 1 + below(3); k > 0 && ids.length; k--) {
            const id = ids.splice(below(ids.length), 1)[0]!;
            body = body.map((line) => caption(line, id));
            ops.push(`caption${id}`);
          }
        }
      }
      const next = [...lines.slice(0, first), ...body].join('\n');
      const where = `seed ${seed}: ${ops.join(' ')}`;
      let landed = false;
      try {
        landed = landPush(live, NOTE, { base, newText: next, force: false }, PUSH).ok;
      } catch (error) {
        expect(error, where).toBeInstanceOf(ReconcileRefused);
      }
      if (landed) tally.landed++;
      else {
        tally.refused++;
        expect(exported(live), `${where}: a refused push lands nothing`).toBe(base);
        expect(ops.some((op) => /^(move|copy)/.test(op)), `${where}: only a moved or copied row is refused`).toBe(true);
      }
      exchange(live, ben);
      const merged = exported(live);
      expect(exported(ben), `${where}: both see the same`).toBe(merged);
      if (landed) {
        for (const id of [...next.matchAll(/Under (\d+)/g)].map((match) => match[1]!)) {
          expect(merged, `${where}: caption ${id} under its own photo`).toContain(`${PHOTO(id)}\\n\\nUnder ${id}`);
          expect(merged.split(`Under ${id}`).length - 1, `${where}: caption ${id} as often as the push has it`).toBe(next.split(`Under ${id}`).length - 1);
        }
      }
      // Her row crossed a row it kept: one of the two was made anew where it moved, and her offline words in it are lost.
      const firstOf = (line: string) => /!\[p(\d+)\.png\]/.exec(line)?.[1];
      const was = lines.slice(first).map(firstOf);
      const order = body.map(firstOf);
      const hers = String((row - 1) * 3 + 1).padStart(2, '0');
      const crossed = order.some((id, k) => id && id !== hers && was.includes(id) && (k < order.indexOf(hers)) !== (was.indexOf(id) < was.indexOf(hers)));
      const kept = merged.includes(`Typed ${typedId}\\n\\n${PHOTO(typedId)}`) && merged.split(`Typed ${typedId}`).length === 2;
      if (kept) tally.typedKept++;
      else if (landed && !removedTyped && crossed && !merged.includes(`Typed ${typedId}`)) tally.typedLostToMove++;
      // Or the row made anew is hers, and the old one stays where it was, holding only her words (the keep rule, T9.57).
      else if (landed && !removedTyped && crossed && merged.split(`Typed ${typedId}`).length === 2) tally.typedKeptWhereItWas++;
      else {
        expect(landed && removedTyped, `${where}: her words leave her photo only with a row the agent removed, or are lost to a move`).toBe(true);
        // A row put where hers was takes her row's place, and so what she typed in it.
        expect(merged.split(`Typed ${typedId}`).length - 1, `${where}: and land at most once`).toBeLessThanOrEqual(1);
        tally.typedGoneWithItsRow++;
      }
    }
    expect(tally.landed + tally.refused).toBe(CASES);
    expect(tally.landed, 'most of the mixes land').toBeGreaterThan(CASES / 2);
    expect(tally.typedLostToMove, 'offline typing lost to a moved row, no more often than now').toBeLessThanOrEqual(LOST_TO_MOVE_ROWS);
  }, 120_000);

  // A row is known by its photos, then by the cells it kept, then by its place between known rows: one that loses or
  // changes its photo stays the same row, and only its changed cells change.
  const typedInto = (live: Y.Doc, row: number, column: number, text: string): { ben: Y.Doc; kind: 'photo' | 'text' | 'empty' } => {
    const ben = copyOf(live);
    const typed = bodyState(ben);
    const cell = tableOf(typed).children![row]!.children![column]!;
    const line = cell.children![0]!;
    const leaf = line.children?.[0] as (Json & { text?: string }) | undefined;
    const kind = JSON.stringify(cell).includes('"image"') ? 'photo' : leaf && typeof leaf.text === 'string' ? 'text' : 'empty';
    // A word of its own after the cell's text, as typing at its end makes it.
    if (kind === 'text') leaf!.text += ` ${text}`;
    else line.children = [{ type: 'text', text, detail: 0, format: 0, mode: 'normal', style: '', version: 1 }];
    reconcileBody(ben, typed, 'typing');
    return { ben, kind };
  };
  const cellsOfLine = (line: string) => line.split('|').slice(1, -1).map((cell) => cell.trim());
  const lineOf = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
  /** A Sheet of `rows` under `head`, each cell's picture after the empty line moss's drop leaves before it. */
  function sheetOf(rows: readonly string[][], head = ['Coats', 'Shoes', 'Bags'].slice(0, rows[0]!.length)): Y.Doc {
    const live = docOf(`${SHEET}${lineOf(head)}\n${lineOf(head.map(() => '---'))}\n${rows.map(lineOf).join('\n')}\n`);
    const state = bodyState(live);
    for (const row of tableOf(state).children!.slice(1)) {
      for (const cell of row.children!) if (JSON.stringify(cell).includes('"image"')) cell.children!.unshift({ ...EMPTY });
    }
    reconcileBody(live, state, 'drop');
    return live;
  }

  // A copy of a row: either copy is the old row, and the note is the same whichever. Her words stay, in one of them. A
  // dropped photo's cell keeps an empty line the file cannot say, so a copy of it cannot be stored as written: refused.
  for (const dropped of [true, false]) {
    it(`a push that copies a row with a photo${dropped ? ' dropped there is refused' : ' lands'}, and words typed meanwhile in it stay`, () => {
      const start = [['Belt', PHOTO('01'), 'Linen'], ['Coat', PHOTO('02'), 'Wool'], ['Hat', PHOTO('03'), 'Felt']];
      const live = dropped ? sheetOf(start) : docOf(`${SHEET}| Coats | Shoes | Bags |\n| --- | --- | --- |\n${start.map(lineOf).join('\n')}\n`);
      const base = exported(live);
      const { ben } = typedInto(live, 2, 2, 'Typed');
      const row = base.split('\n').find((line) => line.startsWith('| Coat '))!;
      const next = base.replace(row, `${row}\n${row}`);
      if (dropped) {
        expect(() => landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toThrow(ReconcileRefused);
        expect(exported(live), 'nothing lands').toBe(base);
        exchange(live, ben);
        expect(exported(live), 'her words stay in her row').toBe(base.replace('| Wool |', '| Wool Typed |'));
        return;
      }
      expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true, changed: true });
      exchange(live, ben);
      const merged = exported(live);
      expect(merged.split('Typed').length - 1, 'her words, once').toBe(1);
      expect([next.replace('| Wool |', '| Wool Typed |'), next.replace(/(\| Wool \|[^]*)\| Wool \|/, '$1| Wool Typed |')], 'in one of the two copies').toContain(merged);
      expect(exported(ben)).toBe(merged);
    });
  }

  it('words typed offline in a row\'s empty cell stay when the agent clears only its photo', () => {
    const live = sheetOf([[PHOTO('01'), 'Coats', ''], ['Belt', 'Linen', '']]);
    const base = exported(live);
    const { ben } = typedInto(live, 1, 2, 'Warm wool');
    const next = base.replace(`\\n${PHOTO('01')}`, '');
    expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true, changed: true });
    expect(exported(live)).toBe(next);
    exchange(live, ben);
    expect(exported(live), 'the row stays, with her words').toBe(next.replace('| Coats |  |', '| Coats | Warm wool |'));
    expect(exported(ben)).toBe(exported(live));
  });

  it('words typed offline in a cell stay in their column when the agent adds a column before it', () => {
    const live = sheetOf([[PHOTO('01'), '', ''], ['', '', 'Linen']]);
    const base = exported(live);
    const { ben } = typedInto(live, 1, 1, 'Warm wool');
    const next = base.replace('| Coats | Shoes | Bags |\n| --- | --- | --- |', '| Coats | New | Shoes | Bags |\n| --- | --- | --- | --- |')
      .split('\n').map((line) => (line.startsWith('| \\n') || line.startsWith('|  |') ? line.replace(/^\| ([^|]*) \|/, (_all, cell: string) => `| ${cell} |  |`) : line)).join('\n');
    expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true, changed: true });
    expect(exported(live)).toBe(next);
    exchange(live, ben);
    expect(exported(live), 'her words are in Shoes, not in the new column').toContain(`| \\n${PHOTO('01')} |  | Warm wool |  |`);
    expect(exported(ben)).toBe(exported(live));
  });

  // A Sheet's columns are untitled at first: a column is known by its header only when it has words found once, then
  // by the photos and cells it holds, then by its place.
  const BLANK = ['', '', ''];
  /** The file with a column put at `at`: its header `title`, `body` in each row below. */
  const withColumn = (file: string, at: number, title: string, body: string) => {
    let row = -1;
    return file.split('\n').map((line) => {
      if (!line.startsWith('|')) return line;
      row++;
      const cells = cellsOfLine(line);
      cells.splice(at, 0, row === 0 ? title : row === 1 ? '---' : body);
      return lineOf(cells);
    }).join('\n');
  };

  it('words typed offline in an untitled column stay in it when the agent adds an untitled price column before it', () => {
    const live = sheetOf([[PHOTO('01'), '', 'Wool'], ['Belt', '', '']], BLANK);
    const base = exported(live);
    const { ben } = typedInto(live, 1, 1, 'Warm wool');
    const next = withColumn(base, 1, '', '$29');
    expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true, changed: true });
    expect(exported(live)).toBe(next);
    exchange(live, ben);
    expect(exported(live), 'her words are in column two, the price cell has only its price').toContain(`| $29 | Warm wool | Wool |`);
    expect(exported(ben)).toBe(exported(live));
  });

  it('an empty untitled column added after the first of a Sheet of six photos lands, and words typed meanwhile above a photo stay', () => {
    const ids = ['01', '02', '03', '04', '05', '06'];
    const live = sheetOf([ids.slice(0, 3).map(PHOTO), ids.slice(3).map(PHOTO)], BLANK);
    const base = exported(live);
    const { ben } = typedInto(live, 1, 1, 'Warm wool');
    const next = withColumn(base, 1, '', '');
    expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true, changed: true });
    expect(exported(live)).toBe(next);
    exchange(live, ben);
    expect(exported(live), 'her words stay above photo two').toContain(`|  | Warm wool\\n\\n${PHOTO('02')} |`);
    expect(exported(ben)).toBe(exported(live));
  });

  it('refuses a push whose new untitled column could be either of two that hold words', () => {
    const live = sheetOf([['Wool', 'Lined', ''], ['Silk', '', 'Short']], BLANK);
    const base = exported(live);
    // Columns two and three go and one empty column comes: it could be either.
    const next = base.split('\n').map((line) => (line.startsWith('|') ? lineOf(cellsOfLine(line).slice(0, 2).map((cell, k) => (k === 1 && cell !== '---' ? '' : cell))) : line)).join('\n');
    expect(next).toContain('| Silk |  |');
    expect(() => landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toThrow(/could be either of two columns/);
    expect(exported(live)).toBe(base);
  });

  const MARK = 'Typed offline';
  const CELL_CASES = 150;
  it(`${CELL_CASES} random mixes of what an agent does to cells, rows and columns with her offline typing in any cell: her words stay in their cell unless the agent removed its row or column or cleared the text she typed into, or no file can say which cell was hers`, () => {
    const tally = { landed: 0, refused: 0, guessRefused: 0, kept: 0, inACopy: 0, goneWithItsRowOrColumn: 0, inItsRowsPlace: 0, lostToMove: 0, keptWhereItWas: 0 };
    for (let seed = 1; seed <= CELL_CASES; seed++) {
      const rand = random(seed);
      const below = (n: number) => Math.floor(rand() * n);
      let photo = 0;
      let words = 0;
      const fresh = () => {
        const kind = rand();
        return kind < 0.4 ? PHOTO(String(++photo).padStart(2, '0')) : kind < 0.75 ? `Coats${++words}` : '';
      };
      // Half the Sheets keep their untitled columns, some have two titled alike.
      const titles = rand();
      const blank = titles < 0.5;
      const start = Array.from({ length: 4 }, () => [fresh(), fresh(), fresh()]);
      const live = sheetOf(start, blank ? BLANK : titles < 0.7 ? ['Coats', 'Coats', 'Bags'] : undefined);
      const base = exported(live);
      const herRow = below(4);
      const herColumn = below(3);
      const { ben, kind: herKind } = typedInto(live, herRow + 1, herColumn, MARK);
      const lines = base.split('\n');
      const first = lines.findIndex((line) => line.startsWith('| ---'));
      const head = cellsOfLine(lines[first - 1]!);
      const rows = lines.slice(first + 1).map((line, id) => ({ id, cells: cellsOfLine(line) }));
      let column = herColumn;
      let gone: string | null = null;
      let emptyRowRemoved = false;
      // Her row and the agent's copies of it: the file cannot say which is the old one.
      const herCopies = new Set<number>();
      // Where each column came from (-1: added), and whether an untitled empty column came or went beside her empty one.
      const origin = head.map((_, k) => k);
      let twinColumn = false;
      const emptyColumn = (k: number) => (blank || head[k] === '') && rows.every((row) => row.cells[k] === '');
      const ops: string[] = [];
      const isPhoto = (value: string) => /!\[p/.test(value);
      const isText = (value: string) => value !== '' && !isPhoto(value);
      for (let n = 1 + below(5); n > 0; n--) {
        const all = rows.flatMap((row, r) => row.cells.map((value, c) => ({ r, c, value })));
        const pick = (test: (value: string) => boolean) => {
          const found = all.filter((cell) => test(cell.value));
          return found.length ? found[below(found.length)]! : null;
        };
        const at = (cell: { r: number; c: number } | null, value: (old: string) => string, op: string) => {
          if (!cell) return;
          rows[cell.r]!.cells[cell.c] = value(rows[cell.r]!.cells[cell.c]!);
          ops.push(`${op}${cell.r},${cell.c}`);
        };
        const ofHers = (cell: { r: number; c: number } | null) => cell && rows[cell.r]!.id === herRow && cell.c === column;
        switch ((['clearPhoto', 'swapPhoto', 'caption', 'clearText', 'changeText', 'fill', 'insertRow', 'removeRow', 'moveRow', 'addColumn', 'removeColumn', 'copyRow'] as const)[below(12)]) {
          case 'clearPhoto': at(pick(isPhoto), () => '', 'clearPhoto'); break;
          case 'swapPhoto': at(pick(isPhoto), (old) => old.replace(/!\[p\d+\.png\]\(assets\/p\d+\.png\)/, () => PHOTO(`s${++photo}`)), 'swap'); break;
          case 'caption': at(pick((value) => isPhoto(value) && !value.includes('Under')), (old) => `${old}\\n\\nUnder`, 'caption'); break;
          case 'clearText': {
            const cell = pick(isText);
            if (ofHers(cell) && herKind === 'text') gone ??= 'cleared';
            at(cell, () => '', 'clearText');
            break;
          }
          case 'changeText': at(pick(isText), () => `Wool${++words}`, 'changeText'); break;
          case 'fill': at(pick((value) => value === ''), () => `Filled${++words}`, 'fill'); break;
          case 'insertRow': {
            const to = below(rows.length + 1);
            rows.splice(to, 0, { id: 100 + n, cells: head.map(() => `Belt${++words}`) });
            ops.push(`insertRow${to}`);
            break;
          }
          case 'removeRow': {
            if (rows.length < 2) break;
            const from = below(rows.length);
            if (rows[from]!.id === herRow) gone ??= 'row';
            else if (rows[from]!.cells.every((value) => value === '') || rows[from - 1]?.id === herRow || rows[from + 1]?.id === herRow) emptyRowRemoved = true;
            rows.splice(from, 1);
            ops.push(`removeRow${from}`);
            break;
          }
          case 'moveRow': {
            if (rows.length < 2) break;
            const from = below(rows.length);
            const [row] = rows.splice(from, 1);
            const to = below(rows.length + 1);
            rows.splice(to, 0, row!);
            ops.push(`moveRow${from}>${to}`);
            break;
          }
          case 'copyRow': {
            const from = below(rows.length);
            const to = below(rows.length + 1);
            if (rows[from]!.id === herRow || herCopies.has(rows[from]!.id)) herCopies.add(200 + n);
            rows.splice(to, 0, { id: 200 + n, cells: [...rows[from]!.cells] });
            ops.push(`copyRow${from}>${to}`);
            break;
          }
          case 'addColumn': {
            const to = below(head.length + 1);
            if ((to === column || to === column + 1) && emptyColumn(column)) twinColumn = true;
            head.splice(to, 0, blank ? '' : `New${++words}`);
            for (const row of rows) row.cells.splice(to, 0, '');
            origin.splice(to, 0, -1);
            if (to <= column) column++;
            ops.push(`addColumn${to}`);
            break;
          }
          case 'removeColumn': {
            // A table of one column the converter reads its own way; two stay.
            if (head.length < 3) break;
            const from = below(head.length);
            if (Math.abs(from - column) === 1 && emptyColumn(from) && emptyColumn(column)) twinColumn = true;
            head.splice(from, 1);
            for (const row of rows) row.cells.splice(from, 1);
            origin.splice(from, 1);
            if (from === column) gone ??= 'column';
            else if (from < column) column--;
            ops.push(`removeColumn${from}`);
            break;
          }
        }
      }
      // Her row emptied whole while an empty row, or one beside it, went: which of the two went, no file can say.
      const hers = rows.find((row) => row.id === herRow);
      if (!gone && emptyRowRemoved && hers?.cells.every((value) => value === '')) gone = 'twin';
      // Or moved past a row that ends as empty as hers.
      if (!gone && hers && ops.some((op) => op.startsWith('moveRow')) && hers.cells.every((value) => value === '')) {
        const at = rows.indexOf(hers);
        if ([rows[at - 1], rows[at + 1]].some((row) => row?.cells.every((value) => value === ''))) gone = 'twin';
      }
      // An untitled empty column came or went beside hers while hers was empty: which is hers, no file can say.
      if (!gone && twinColumn) gone = 'twinColumn';
      // Her row kept nothing of what it held while rows came, went or moved: no file tells that from a row removed and
      // another added.
      if (!gone && hers && ops.some((op) => /^(moveRow|insertRow|removeRow)/.test(op))) {
        const was = cellsOfLine(lines[first + 1 + herRow]!);
        const files = (value: string) => [...value.matchAll(/p(s?\d+)\.png/g)].map((match) => match[1]);
        const keptFilled = hers.cells.some((value) => value !== '' && (was.includes(value) || files(value).some((file) => was.some((old) => files(old).includes(file)))));
        const same = hers.cells.filter((value, k) => origin[k]! >= 0 && value === was[origin[k]!]).length;
        if (!keptFilled && same * 2 < hers.cells.length) gone = 'rewritten';
        // Or kept none of its words while an empty row, or one beside it, went: no file tells it from that row.
        else if (!keptFilled && emptyRowRemoved) gone = 'twin';
      }
      const next = [...lines.slice(0, first - 1), lineOf(head), lineOf(head.map(() => '---')), ...rows.map((row) => lineOf(row.cells))].join('\n');
      const where = `seed ${seed} (she types in a ${herKind} cell): ${ops.join(' ')}`;
      let landed = false;
      let refusal = '';
      try {
        const outcome = landPush(live, NOTE, { base, newText: next, force: false }, PUSH);
        landed = outcome.ok;
        if (!outcome.ok) refusal = outcome.reason;
      } catch (error) {
        expect(error, where).toBeInstanceOf(ReconcileRefused);
        refusal = String(error);
      }
      expect(exported(live), `${where}: the push lands as written, or nothing lands`).toBe(landed ? next : base);
      if (landed) tally.landed++;
      else {
        tally.refused++;
        // Refused only for a row moved or copied, which a push never does (it lists it), for a row or column that could be either
        // of two, or for most of the note deleted.
        const guessed = /could be either of two (rows|columns)/.test(refusal);
        if (guessed) tally.guessRefused++;
        expect(ops.some((op) => /^(moveRow|copyRow)/.test(op)) || guessed || refusal === 'degenerate', `${where}: refused for a move or a copy (${refusal})`).toBe(true);
      }
      exchange(live, ben);
      const merged = exported(live);
      expect(exported(ben), `${where}: both see the same`).toBe(merged);
      const marks = merged.split(MARK).length - 1;
      expect(marks, `${where}: her words at most once`).toBeLessThanOrEqual(1);
      // A cell the agent cleared while she typed in it keeps her words (the keep rule, T9.57), in a line of their own
      // before the agent's empty one.
      // A row or column the agent removed while she typed in one of its cells keeps that cell (the keep rule, T9.57): alone
      // on a line of its own, or one past the row's width.
      const width = cellsOfLine(merged.split('\n').find((line) => line.startsWith('| ---')) ?? '').length;
      const rest = merged.split('\n').flatMap((line) => {
        if (!line.includes(MARK) || !line.startsWith('|') || cellsOfLine(line).length === width) return [line];
        const cells = cellsOfLine(line).filter((cell) => !cell.includes(MARK));
        return cells.length ? [lineOf(cells)] : [];
      }).join('\n');
      expect(rest.replace(/(?<=[^\s|]) Typed offline/g, '').split(`${MARK}\\n\\n`).join('\\n').split(`${MARK}\\n`).join('').split(MARK).join(''), `${where}: the rest is the push's`).toBe(landed ? next : base);
      const mLines = merged.split('\n');
      const body = mLines.slice(mLines.findIndex((line) => line.startsWith('| ---')) + 1).map(cellsOfLine);
      const found = body.flatMap((cells, r) => cells.flatMap((value, c) => (value.includes(MARK) ? [[r, c]] : [])));
      const herCell = !landed ? [herRow, herColumn] : hers && gone !== 'column' ? [rows.indexOf(hers), column] : null;
      const inACopy = landed && found.length === 1 && found[0]![1] === column && herCopies.has(rows[found[0]![0]]?.id ?? -1);
      // Her row crossed a row it kept: one of the two was made anew where it moved, and her offline words in it are lost.
      const crossed = !!hers && rows.some((other, k) => other.id < 100 && other.id !== herRow && (k < rows.indexOf(hers)) !== (other.id < herRow));
      // Or the old row stays where it was, holding only her cell (the keep rule, T9.57).
      const keptAlone = found.length === 1 && body[found[0]![0]]!.length < width;
      if (inACopy) tally.inACopy++;
      else if (landed && crossed && !found.length) tally.lostToMove++;
      else if (landed && crossed && keptAlone) tally.keptWhereItWas++;
      else if (!landed || !gone) {
        expect(found, `${where}: her words in her cell`).toEqual([herCell]);
        tally.kept++;
      } else if (found.length && herCell && found[0]![0] === herCell[0] && found[0]![1] === herCell[1]) tally.kept++;
      else if (found.length) {
        expect(['row', 'column', 'twin', 'twinColumn'], `${where}: her words left her cell only with its row or column, into the one in its place`).toContain(gone);
        tally.inItsRowsPlace++;
      } else tally.goneWithItsRowOrColumn++;
    }
    expect(tally.landed + tally.refused).toBe(CELL_CASES);
    expect(tally.landed, 'most of the mixes land').toBeGreaterThan(CELL_CASES / 2);
    expect(tally.guessRefused, 'few are refused as a guess').toBeLessThan(CELL_CASES / 10);
    expect(tally.lostToMove, 'offline typing lost to a moved row, no more often than now').toBeLessThanOrEqual(LOST_TO_MOVE_CELLS);
  }, 120_000);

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

  it('caps a width too large to write back, so the file keeps a widths comment that reads', () => {
    const live = docOf(`${SHEET}${WIDTHS}\n${TABLE}`);
    const base = exported(live);
    const next = base.replace('400, 200, 300', () => '400, 200, 100000000000000000000');
    expect(landPush(live, NOTE, { base, newText: next, force: false }, PUSH)).toMatchObject({ ok: true });
    const capped = base.replace('400, 200, 300', () => '400, 200, 10000');
    expect(exported(live)).toBe(capped);
    expect(exported(docOf(exported(live))), 'and a reload reads the same').toBe(capped);
    expect(Math.max(...([...sheetWidthsMap(live).values()] as number[]))).toBe(10_000);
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
