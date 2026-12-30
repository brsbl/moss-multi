// Going back to the server the live site ran before Sheets (01044ca8), with a Sheet made here: a person and an agent
// edit it and push to it there, and lose no words, pictures or comments; its shared widths may go, nothing else
// (docs/design/sheet-page.md). scripts/ci/sheet-way-back.mjs runs this file's make and back phases around
// sheet-way-back.old.test.ts on the old build; without SHEET_WAY_BACK_DIR only the round trip here runs.
// @p:col-1 @p:agt-1 @p:tech-5
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { COMMENTS_CLIENT_META, DocComments, listComments } from './doc/comments.ts';
import type { DocStore } from './doc/persistence.ts';
import { exportDocMarkdown, importBody } from './server-doc.ts';

/** A Sheet as an agent writes one: shared widths, two rows of pictures with their notes. */
export const SHEET_FILE = [
  '---',
  'page: sheet',
  '---',
  '<!-- moss-table-column-widths: 300, 200, 400 -->',
  '| Type | Color | Layout |',
  '| --- | --- | --- |',
  '| ![Studio home page](assets/studio-home.png)\\n\\n**Like** one huge serif line, set loose. | ![Hamamatsu](assets/hiroshige.jpg)\\n\\n**Like** muted teal next to straw yellow. | ![Archive grid](assets/archive-grid.png)\\n\\n**Like** a dense index for older work. |',
  '| ![Alphabet W](assets/kilian-w.jpg)\\n\\n**Like** the hairline flourishes. | ![The Great Wave](assets/great-wave.jpg)\\n\\n**Like** Prussian blue on warm paper. | ![A Japanese Madonna](assets/hyde.jpg)\\n\\n**Like** the tall frame. |',
  '',
].join('\n');
export const PICTURES = ['studio-home.png', 'hiroshige.jpg', 'archive-grid.png', 'kilian-w.jpg', 'great-wave.jpg', 'hyde.jpg'];
/** Comments on a note, a column title and a picture's words. */
export const QUOTES = { c1: 'one huge serif line', c2: 'Color', c3: 'Prussian blue' } as const;
export const NOTE = 'sheet-way-back';

const DIR = process.env.SHEET_WAY_BACK_DIR;
const PHASE = process.env.SHEET_WAY_BACK_PHASE;

/** Each node's type in the body, depth first: what a push that replaced the table would change. */
function typesOf(doc: Y.Doc): string[] {
  const out: string[] = [];
  const walk = (type: unknown): void => {
    if (type instanceof Y.XmlText) {
      out.push(String(type.getAttribute('__type')));
      for (const op of type.toDelta() as { insert: unknown }[]) if (op.insert instanceof Y.AbstractType) walk(op.insert);
    } else if (type instanceof Y.XmlElement) {
      out.push(String(type.getAttribute('__type')));
    } else if (type instanceof Y.Map) {
      out.push(String(type.get('__type')));
    }
  };
  walk(doc.get('root', Y.XmlText));
  return out;
}

/** The Yjs identity of the body's first table and of its first row: a replaced table has new ones. */
function tableIdentity(doc: Y.Doc): string {
  for (const op of doc.get('root', Y.XmlText).toDelta() as { insert: unknown }[]) {
    if (!(op.insert instanceof Y.XmlText) || op.insert.getAttribute('__type') !== 'table') continue;
    const row = (op.insert.toDelta() as { insert: unknown }[]).find((part) => part.insert instanceof Y.XmlText)?.insert as Y.XmlText | undefined;
    const id = (type: { _item: Y.Item | null } | undefined) => (type?._item ? `${type._item.id.client}:${type._item.id.clock}` : 'none');
    return `${id(op.insert)}/${id(row)}`;
  }
  return 'no table';
}

function storeFor(r: string): DocStore {
  const meta = new Map([[COMMENTS_CLIENT_META, r]]);
  return { meta: (key: string) => meta.get(key) ?? null, setMeta: (key: string, value: string) => void meta.set(key, value) } as unknown as DocStore;
}

/** The Sheet made here, with its comments, as the DocDO stores it. */
function made(): { doc: Y.Doc; comments: DocComments; r: string } {
  const doc = new Y.Doc();
  const end = SHEET_FILE.indexOf('\n---\n', 4) + 5;
  importBody(doc, SHEET_FILE.slice(end), undefined, SHEET_FILE.slice(0, end));
  const store = storeFor('');
  const comments = new DocComments(doc, store);
  for (const [id, quote] of Object.entries(QUOTES)) {
    expect(comments.create({ author: 'ada', id, text: `On ${quote}`, anchor: { quote } })).toMatchObject({ ok: true });
  }
  comments.flush();
  return { doc, comments, r: String(store.meta(COMMENTS_CLIENT_META)) };
}

describe('a Sheet made here, read here @p:col-1', () => {
  it('keeps its pictures, words, widths and comments', () => {
    const { doc } = made();
    const file = exportDocMarkdown(doc, NOTE);
    expect(file).toContain('<!-- moss-table-column-widths: 300, 200, 400 -->');
    for (const picture of PICTURES) expect(file).toContain(picture);
    expect(typesOf(doc).filter((type) => type === 'image')).toHaveLength(PICTURES.length);
    expect(listComments(doc).map(({ id, quote, status }) => [id, quote, status])).toEqual(
      Object.entries(QUOTES).map(([id, quote]) => [id, quote, 'anchored']));
  });
});

describe.runIf(DIR && PHASE === 'make')('going back to 01044ca8: the Sheet as this build stores it', () => {
  it('is written for the old build', () => {
    const { doc, r } = made();
    mkdirSync(DIR!, { recursive: true });
    writeFileSync(join(DIR!, 'made.bin'), Y.encodeStateAsUpdate(doc));
    writeFileSync(join(DIR!, 'made.json'), JSON.stringify({
      r, file: exportDocMarkdown(doc, NOTE), types: typesOf(doc), table: tableIdentity(doc), comments: listComments(doc),
    }));
  });
});

describe.runIf(DIR && PHASE === 'back')('going back to 01044ca8 and forward again', () => {
  it('this build reads what the old one wrote, every word, picture and comment there', () => {
    const old = JSON.parse(readFileSync(join(DIR!, 'old.json'), 'utf8')) as { file: string; comments: unknown[]; r: string };
    const doc = new Y.Doc();
    Y.applyUpdate(doc, readFileSync(join(DIR!, 'old.bin')), 'persistence');
    const comments = new DocComments(doc, storeFor(old.r));
    comments.flush();
    const file = exportDocMarkdown(doc, NOTE);
    for (const picture of PICTURES) expect(file).toContain(picture);
    for (const words of ['Prussian blue on warm paper, as printed', 'A dense index for older work']) expect(file).toContain(words);
    expect(listComments(doc)).toEqual(old.comments);
    expect(listComments(doc).every((comment) => comment.status === 'anchored')).toBe(true);
  });
});
