// The old build's half of sheet-way-back.test.ts: copied into a checkout of 96329b87 (the server the live site ran
// before Sheets) by scripts/ci/sheet-way-back.mjs and run there. It reads the Sheet this build stored, takes a person's
// edit and an agent's push of a caption, each pushed as the old server takes them, and finds every word, picture and
// comment where it was, the table itself untouched. In this build it is skipped.
// @p:col-1 @p:agt-1
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { COMMENTS_CLIENT_META, DocComments, listComments } from './doc/comments.ts';
import type { DocStore } from './doc/persistence.ts';
import { landPush } from './push.ts';
import { exportDocMarkdown } from './server-doc.ts';

const NOTE = 'sheet-way-back';
const PICTURES = ['studio-home.png', 'hiroshige.jpg', 'archive-grid.png', 'kilian-w.jpg', 'great-wave.jpg', 'hyde.jpg'];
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

describe.runIf(DIR && PHASE === 'old')('a Sheet made on the next build, edited on 96329b87', () => {
  it('keeps every word, picture and comment through a pull-and-push and a push of a file from the next build', () => {
    const made = JSON.parse(readFileSync(join(DIR!, 'made.json'), 'utf8')) as {
      r: string; file: string; types: string[]; table: string; comments: { id: string; quote: string | null; status: string | null }[];
    };
    const doc = new Y.Doc();
    Y.applyUpdate(doc, readFileSync(join(DIR!, 'made.bin')), 'persistence');
    const comments = new DocComments(doc, storeFor(made.r));
    comments.flush();
    const anchored = () => listComments(doc).map(({ id, quote, status }) => ({ id, quote, status }));
    expect(anchored()).toEqual(made.comments.map(({ id, quote, status }) => ({ id, quote, status })));

    // An agent pulls the note from this server and pushes a caption edit.
    const pulled = exportDocMarkdown(doc, NOTE);
    for (const picture of PICTURES) expect(pulled).toContain(picture);
    const edited = pulled.replace('Prussian blue on warm paper.', () => 'Prussian blue on warm paper, as printed.');
    expect(edited).not.toBe(pulled);
    expect(landPush(doc, NOTE, { base: pulled, newText: edited, force: false }, 'way-back-agent')).toMatchObject({ ok: true });
    comments.flush();

    // Another pushes the file the next build gave them, widths comment and all, with an edit of its own.
    const stale = made.file.replace('a dense index for older work.', () => 'A dense index for older work.');
    expect(stale).not.toBe(made.file);
    expect(landPush(doc, NOTE, { base: made.file, newText: stale, force: false }, 'way-back-file')).toMatchObject({ ok: true });
    comments.flush();

    const file = exportDocMarkdown(doc, NOTE);
    for (const picture of PICTURES) expect(file).toContain(picture);
    for (const words of ['Prussian blue on warm paper, as printed.', '**Like** A dense index for older work.', 'one huge serif line', 'the tall frame']) {
      expect(file).toContain(words);
    }
    expect(typesOf(doc), 'no block was replaced or lost').toEqual(made.types);
    expect(tableIdentity(doc), 'the table is the same table').toBe(made.table);
    expect(anchored(), 'every comment still on its words').toEqual(made.comments.map(({ id, quote, status }) => ({ id, quote, status })));
    writeFileSync(join(DIR!, 'old.bin'), Y.encodeStateAsUpdate(doc));
    writeFileSync(join(DIR!, 'old.json'), JSON.stringify({ r: made.r, file, comments: listComments(doc) }));
  });
});
