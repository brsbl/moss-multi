// Pictures dropped, pasted or chosen on a Sheet go one per cell, in the order given, each as its upload finishes,
// filling the next empty cells and adding rows as needed; a failed upload keeps its cell (docs/design/sheet-page.md).
// Where they go is held from the drop, by the cell: a cell someone wrote in or filled meanwhile is passed over, never
// written over; a cell or column gone sends them on, a table gone puts them where it was, never into another table or
// the selection; two picks made one before the other has uploaded each land their own pictures; until they land, leaving the page
// or the note's pane asks first, and leaving anyway stops them. Several chosen at once land each as it uploads.
// @p:note-8
import { $createTableNodeWithDimensions, $isTableNode, type TableCellNode } from '@lexical/table';
import { $createNodeSelection, $createParagraphNode, $createTextNode, $getRoot, $isElementNode, $setSelection, type LexicalNode } from 'lexical';
import { unsavedHere } from '../collab/unacked.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConverterEditor } from '@moss-multi/sync/converter';
import { createImagesApi, pastedFileInput } from '../media/uploads.ts';
import { AnnouncedRefusal, refusalMessage } from '../refusal.ts';
import { onPicked, takePicked } from '../media/pick-slots.ts';
import { holdSheetFill, holdSheetPick, pasteIntoSheet } from './fill.ts';
import { leaveSheetNotes, trackSheetFill } from './landing.ts';
import { $bodyCells, $sheetTables, markSheetEditor } from './table.ts';

/** A medium, as a labelled paragraph: the fill places nodes, whatever they are. */
const medium = (name: string): LexicalNode => $createParagraphNode().append($createTextNode(`[${name}]`));

function sheet(rows: string[][]) {
  const editor = createConverterEditor();
  editor.update(() => {
    $getRoot().append($createParagraphNode().append($createTextNode('Intro')));
    const table = $createTableNodeWithDimensions(rows.length, rows[0]!.length, { rows: true, columns: false });
    rows.forEach((cells, r) => cells.forEach((text, c) => {
      const cell = (table.getChildAtIndex(r) as unknown as { getChildAtIndex(i: number): TableCellNode }).getChildAtIndex(c);
      cell.clear();
      cell.append(text ? $createParagraphNode().append($createTextNode(text)) : $createParagraphNode());
    }));
    $getRoot().append(table);
  }, { discrete: true });
  return editor;
}

const rowsOf = (editor: ReturnType<typeof createConverterEditor>): string[][] => editor.getEditorState().read(() =>
  $sheetTables()[0]!.getChildren().map((row) => ($isElementNode(row) ? row.getChildren() : []).map((cell) => ($isElementNode(cell) ? cell.getChildren().map((block) => block.getTextContent()).filter(Boolean).join('/') : ''))));

const TITLES = ['Picture', 'Type', 'Notes'];

describe('several pictures go one per cell @p:note-8', () => {
  it('fills the next empty cells in order as each lands, keeps a failed one\'s cell and adds rows', () => {
    const editor = sheet([TITLES, ['', 'Serif', ''], ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 0))!;
    fill.place(() => medium('1'));
    expect(rowsOf(editor), 'the first lands as its upload ends').toEqual([TITLES, ['[1]', 'Serif', ''], ['', '', '']]);
    for (const make of [null, () => medium('3'), () => medium('4'), () => medium('5'), () => medium('6')]) fill.place(make);
    fill.release();
    expect(rowsOf(editor)).toEqual([TITLES, ['[1]', 'Serif', ''], ['[3]', '[4]', '[5]'], ['[6]', '', '']]);
  });

  it('a cell someone writes in during the upload is passed over, never written over', () => {
    const editor = sheet([TITLES, ['', '', ''], ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 0))!;
    editor.update(() => {
      const [first, second] = $bodyCells($sheetTables()[0]!);
      first!.getFirstChildOrThrow<ReturnType<typeof $createParagraphNode>>().append($createTextNode('Ben'));
      second!.getFirstChildOrThrow<ReturnType<typeof $createParagraphNode>>().append($createTextNode('Cy'));
    }, { discrete: true });
    for (const name of ['a', 'b']) fill.place(() => medium(name));
    fill.release();
    expect(rowsOf(editor)).toEqual([TITLES, ['Ben', 'Cy', '[a]'], ['[b]', '', '']]);
  });

  it('a cell deleted during the upload sends its pictures on to the next empty cells', () => {
    const editor = sheet([TITLES, ['', 'Serif', ''], ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 1))!;
    editor.update(() => { $bodyCells($sheetTables()[0]!)[1]!.remove(); }, { discrete: true });
    fill.place(() => medium('a'));
    fill.release();
    expect(rowsOf(editor)).toEqual([TITLES, ['', '[a]'], ['', '', '']]);
  });

  it('the last column deleted during the upload: the pictures go on from where they were, none lost', () => {
    const editor = sheet([TITLES, ['x', 'x', 'x'], ['x', 'x', 'x'], ['x', 'x', 'x'], ['x', 'x', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 11))!;
    editor.update(() => {
      for (const row of $sheetTables()[0]!.getChildren()) if ($isElementNode(row)) row.getLastChild()?.remove();
    }, { discrete: true });
    for (const name of ['a', 'b', 'c']) fill.place(() => medium(name));
    fill.release();
    expect(rowsOf(editor).slice(5)).toEqual([['[a]', '[b]'], ['[c]', '']]);
  });

  it('the table deleted during the upload: the pictures go on new lines where it was, the selection untouched', () => {
    const editor = sheet([TITLES, ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 0))!;
    editor.update(() => {
      $sheetTables()[0]!.remove();
      $getRoot().getFirstChildOrThrow<ReturnType<typeof $createParagraphNode>>().select(0, 5);
    }, { discrete: true });
    for (const name of ['a', 'b']) fill.place(() => medium(name));
    fill.release();
    expect(editor.getEditorState().read(() => $getRoot().getChildren().map((block) => block.getTextContent()))).toEqual(['Intro', '[a]', '[b]']);
  });

  it('a table deleted during the upload never sends its pictures into another table: they go where it was', () => {
    const editor = createConverterEditor();
    editor.update(() => {
      for (const name of ['Coats', 'Shoes']) {
        $getRoot().append($createParagraphNode().append($createTextNode(name)), $createTableNodeWithDimensions(2, 3, { rows: true, columns: false }));
      }
      $getRoot().append($createParagraphNode().append($createTextNode('End')));
    }, { discrete: true });
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 0))!;
    editor.update(() => $sheetTables()[0]!.remove(), { discrete: true });
    for (const name of ['a', 'b']) fill.place(() => medium(name));
    fill.release();
    expect(editor.getEditorState().read(() => $getRoot().getChildren().map((block) => ($isTableNode(block) ? 'table' : block.getTextContent()))))
      .toEqual(['Coats', '[a]', '[b]', 'Shoes', 'table', 'End']);
    expect(editor.getEditorState().read(() => $bodyCells($sheetTables()[0]!).every((cell) => cell.getTextContent() === '')), 'Shoes is untouched').toBe(true);
  });

  it('two people dropping on the same cell, one after the other\'s has arrived, each get cells of their own', () => {
    const editor = sheet([TITLES, ['', '', '']]);
    markSheetEditor(editor, true);
    const ada = holdSheetFill(editor, cellKey(editor, 0))!;
    const ben = holdSheetFill(editor, cellKey(editor, 0))!;
    for (const name of ['a1', 'a2']) ada.place(() => medium(name));
    for (const name of ['b1', 'b2']) ben.place(() => medium(name));
    ada.release();
    ben.release();
    expect(rowsOf(editor)).toEqual([TITLES, ['[a1]', '[a2]', '[b1]'], ['[b2]', '', '']]);
  });

  it('until the last picture lands, leaving the page asks first; a released fill lands nothing more', () => {
    const editor = sheet([TITLES, ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 0))!;
    expect(unsavedHere()).toBe('unacked');
    fill.place(() => medium('a'));
    fill.release();
    expect(unsavedHere()).toBeNull();
    fill.place(() => medium('late'));
    expect(rowsOf(editor), 'nothing lands after the release').toEqual([TITLES, ['[a]', '', '']]);
  });

  it('leaves an ordinary note and a place outside the Sheet\'s table to moss', () => {
    const editor = sheet([TITLES, ['', '', '']]);
    expect(holdSheetFill(editor, cellKey(editor, 0)), 'not a Sheet').toBeNull();
    markSheetEditor(editor, true);
    const outside = editor.getEditorState().read(() => $getRoot().getFirstChild()!.getKey());
    expect(holdSheetFill(editor, outside), 'outside the table').toBeNull();
    expect(editor.getEditorState().read(() => $getRoot().getChildren().filter($isTableNode).length)).toBe(1);
  });
});

/** The key of the body cell at `index`, in reading order. */
const cellKey = (editor: ReturnType<typeof createConverterEditor>, index: number): string =>
  editor.getEditorState().read(() => $bodyCells($sheetTables()[0]!)[index]!.getKey());

describe('leaving a note while its pictures upload @p:note-8', () => {
  afterEach(() => vi.unstubAllGlobals());
  const answering = (answer: boolean) => {
    const confirm = vi.fn(() => answer);
    vi.stubGlobal('window', { confirm, addEventListener: () => {}, removeEventListener: () => {} });
    return confirm;
  };

  it('asks only for that note: an unrelated one is never held up; Cancel stays, leaving anyway stops its pictures', () => {
    const stop = vi.fn();
    const fill = {};
    trackSheetFill(fill, 'sheet', stop);
    const confirm = answering(false);
    expect(leaveSheetNotes('other'), 'another note leaves at once').toBe(true);
    expect(leaveSheetNotes(null), 'and a pane with no note').toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(leaveSheetNotes('other', 'sheet'), 'Cancel keeps the note open').toBe(false);
    expect(stop).not.toHaveBeenCalled();
    answering(true);
    expect(leaveSheetNotes('sheet'), 'she leaves anyway').toBe(true);
    expect(stop).toHaveBeenCalledOnce();
    trackSheetFill(fill, null, null);
    const after = answering(false);
    expect(leaveSheetNotes('sheet'), 'with nothing uploading it leaves at once').toBe(true);
    expect(after).not.toHaveBeenCalled();
  });
});

describe('several files chosen at once @p:note-8', () => {
  it('each lands as it uploads, and a refused or cut-off one keeps its cell without holding back the others', () => {
    const editor = sheet([TITLES, ['', '', '']]);
    markSheetEditor(editor, true);
    editor.update(() => $bodyCells($sheetTables()[0]!)[0]!.selectStart(), { discrete: true });
    const pick = holdSheetPick<{ name: string }>(editor, (result) => medium(result.name))!;
    const picked = takePicked()!;
    picked({ name: 'a' });
    expect(rowsOf(editor), 'the first is in before the next uploads').toEqual([TITLES, ['[a]', '', '']]);
    picked(null);
    picked({ name: 'c' });
    pick.release();
    picked({ name: 'late' });
    expect(rowsOf(editor)).toEqual([TITLES, ['[a]', '', '[c]']]);
  });

  it('a cut-off answer is a failed upload of that file alone', async () => {
    const ok = (name: string) => new Response(JSON.stringify({ relativePath: `assets/${name}`, filename: name }), { status: 201 });
    const cut = new Response(new ReadableStream({ start: (controller) => controller.error(new Error('cut off')) }), { status: 201 });
    const answers = [ok('a.png'), cut, ok('c.png')];
    const files = ['a.png', 'b.png', 'c.png'].map((name) => new File(['x'], name, { type: 'image/png' }));
    const heard: (string | null)[] = [];
    const api = createImagesApi({ request: async () => answers.shift()!, chooseFiles: async () => files, share: () => null });
    const forget = onPicked<{ filename: string }>((result) => heard.push(result ? result.filename : null));
    const results = await api.pick({ noteId: 'n' });
    forget();
    expect(results.map((result) => result.filename)).toEqual(['a.png', 'c.png']);
    expect(heard, 'each as it uploads, in the order chosen').toEqual(['a.png', null, 'c.png']);
  });

  it('a second pick made before the first has uploaded: each picture lands, in the cells of its own pick', async () => {
    const editor = sheet([TITLES, ['', '', ''], ['', '', '']]);
    markSheetEditor(editor, true);
    // Each upload answers when the test says, so the first is still uploading when the second is chosen.
    const answer = new Map<string, () => void>();
    const choices = [['a.png'], ['b.png']];
    const api = createImagesApi({
      request: (path) => new Promise<Response>((resolve) => {
        const name = new URLSearchParams(path.slice(path.indexOf('?'))).get('filename')!;
        answer.set(name, () => resolve(new Response(JSON.stringify({ relativePath: `assets/${name}`, filename: name }), { status: 201 })));
      }),
      chooseFiles: async () => choices.shift()!.map((name) => new File(['x'], name, { type: 'image/png' })),
      share: () => null,
    });
    const pickAt = (index: number) => {
      editor.update(() => $bodyCells($sheetTables()[0]!)[index]!.selectStart(), { discrete: true });
      const hold = holdSheetPick<{ filename: string }>(editor, (result) => medium(result.filename))!;
      return api.pick({ noteId: 'n' }).finally(() => hold.release());
    };
    const first = pickAt(0);
    const second = pickAt(3);
    await vi.waitFor(() => expect([...answer.keys()].sort()).toEqual(['a.png', 'b.png']));
    answer.get('b.png')!();
    await second;
    answer.get('a.png')!();
    await first;
    expect(rowsOf(editor)).toEqual([TITLES, ['[a.png]', '', ''], ['[b.png]', '', '']]);
  });
});

const saved = (name: string) => new Response(JSON.stringify({ relativePath: `assets/${name}`, filename: name }), { status: 201 });
const paste = { preventDefault: () => {}, stopPropagation: () => {} } as unknown as ClipboardEvent;

describe('pasting several files @p:note-8', () => {
  it('after clicking a picture, every file lands in order from its cell, each sent as the file itself', async () => {
    const editor = sheet([TITLES, ['', '', ''], ['', '', '']]);
    markSheetEditor(editor, true);
    editor.update(() => {
      const cell = $bodyCells($sheetTables()[0]!)[0]!;
      const picture = medium('pic');
      cell.append(picture);
      const selection = $createNodeSelection();
      selection.add(picture.getKey());
      $setSelection(selection);
    }, { discrete: true });
    const files = ['a.png', 'b.png', 'c.png'].map((name) => new File([`bytes of ${name}`], name, { type: 'image/png' }));
    const bodies: unknown[] = [];
    const api = createImagesApi({
      request: async (path, init) => {
        bodies.push(init?.body);
        return saved(new URLSearchParams(path.slice(path.indexOf('?'))).get('filename')!);
      },
      chooseFiles: async () => [], share: () => null,
    });
    expect(pasteIntoSheet(editor, paste, files, async (file, signal) => {
      const result = await api.save(pastedFileInput(file, file.name, 'n', signal));
      return { path: result.relativePath, make: () => medium(result.filename) };
    }), 'the Sheet takes the paste').toBe(true);
    await vi.waitFor(() => expect(bodies).toHaveLength(3));
    await vi.waitFor(() => expect(rowsOf(editor)).toEqual([TITLES, ['[pic]/[a.png]', '[b.png]', '[c.png]'], ['', '', '']]));
    expect(bodies, 'the pasted files themselves, in order: no base64 round trip').toEqual(files);
    bodies.forEach((body, index) => expect(body).toBe(files[index]));
  });

  it('a file that can\'t be read is named once in the notice band; it keeps its cell and the rest land', async () => {
    const editor = sheet([TITLES, ['', '', ''], ['', '', '']]);
    markSheetEditor(editor, true);
    editor.update(() => $bodyCells($sheetTables()[0]!)[0]!.selectStart(), { discrete: true });
    const files = ['a.png', 'b.png', 'c.png', 'd.png', 'e.png'].map((name) => new File(['x'], name, { type: 'image/png' }));
    const unreadable = new Set(['b.png', 'd.png']);
    pasteIntoSheet(editor, paste, files, async (file) => {
      if (unreadable.has(file.name)) throw new DOMException('The file could not be read.', 'NotReadableError');
      if (file.name === 'e.png') throw new AnnouncedRefusal('That file is too large to upload.');
      return { path: file.name, make: () => medium(file.name) };
    });
    await vi.waitFor(() => expect(rowsOf(editor)).toEqual([TITLES, ['[a.png]', '', '[c.png]'], ['', '', '']]));
    expect(refusalMessage()).toBe('“b.png”, “d.png” couldn’t be read, so they weren’t added.');
  });

  it('one unreadable dropped file is named alone; a refusal already announced is not named again', () => {
    const editor = sheet([TITLES, ['', '', '']]);
    markSheetEditor(editor, true);
    const fill = holdSheetFill(editor, cellKey(editor, 0))!;
    fill.place(() => medium('a'));
    fill.fail('b.png', new DOMException('The file could not be read.', 'NotReadableError'));
    fill.fail('c.png', new AnnouncedRefusal('That file is too large to upload.'));
    fill.place(() => medium('d'));
    fill.release();
    expect(rowsOf(editor)).toEqual([TITLES, ['[a]', '', ''], ['[d]', '', '']]);
    expect(refusalMessage()).toBe('“b.png” couldn’t be read, so it wasn’t added.');
  });
});

describe('leaving stops the uploads @p:note-8', () => {
  /** A pick on the first cell whose uploads answer when the test says; `first` is the first answer. */
  function pickThree(first: () => Response) {
    const editor = sheet([TITLES, ['', '', '']]);
    markSheetEditor(editor, true);
    editor.update(() => $bodyCells($sheetTables()[0]!)[0]!.selectStart(), { discrete: true });
    const sent: string[] = [];
    let answer: (response: Response) => void = () => {};
    const api = createImagesApi({
      request: (path, init) => new Promise<Response>((resolve, reject) => {
        sent.push(new URLSearchParams(path.slice(path.indexOf('?'))).get('filename')!);
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
        answer = resolve;
      }),
      chooseFiles: async () => ['a.png', 'b.png', 'c.png'].map((name) => new File(['x'], name, { type: 'image/png' })),
      share: () => null,
    });
    const hold = holdSheetPick<{ filename: string }>(editor, (result) => medium(result.filename))!;
    const picking = api.pick({ noteId: 'n' }).finally(() => hold.release());
    return { editor, sent, picking, hold, answerFirst: () => answer(first()) };
  }

  it('leaving while the first upload is on its way: no later upload starts', async () => {
    const { editor, sent, picking, hold } = pickThree(() => saved('a.png'));
    await vi.waitFor(() => expect(sent).toEqual(['a.png']));
    hold.release(); // what leaving anyway does (landing.ts)
    await picking;
    expect(sent, 'nothing more is sent').toEqual(['a.png']);
    expect(rowsOf(editor)).toEqual([TITLES, ['', '', '']]);
  });

  it('leaving while an upload waits to be sent again: it is not sent again, nor the rest', async () => {
    const limited = () => new Response('{}', { status: 429, headers: { 'retry-after': '60' } });
    const { sent, picking, hold, answerFirst } = pickThree(limited);
    await vi.waitFor(() => expect(sent).toEqual(['a.png']));
    answerFirst();
    await new Promise((resolve) => setTimeout(resolve, 10)); // now in the 60 s wait
    hold.release();
    await picking;
    expect(sent).toEqual(['a.png']);
  });
});
