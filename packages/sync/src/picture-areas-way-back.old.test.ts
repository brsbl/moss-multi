// The old build's half of picture-areas-way-back.test.ts: copied into a checkout of the build before the
// picture-areas switch by scripts/ci/picture-areas-way-back.mjs and run there. That build knows nothing of parts of
// pictures. It takes an edit of the comment's words, a reply and an agent's push of a caption, and every word,
// picture and comment is where it was, with the part still on the comment's record. In this build it is skipped.
// @p:mean-1 @p:agt-1
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { COMMENTS_CLIENT_META, DocComments, listComments } from './doc/comments.ts';
import type { DocStore } from './doc/persistence.ts';
import { landPush } from './push.ts';
import { exportDocMarkdown } from './server-doc.ts';

const NOTE = 'picture-areas-way-back';
const PICTURES = ['assets/collar.jpg', 'assets/cuff.jpg'];
const DIR = process.env.PICTURE_AREAS_WAY_BACK_DIR;
const PHASE = process.env.PICTURE_AREAS_WAY_BACK_PHASE;

function storeFor(r: string): DocStore {
  const meta = new Map([[COMMENTS_CLIENT_META, r]]);
  return { meta: (key: string) => meta.get(key) ?? null, setMeta: (key: string, value: string) => void meta.set(key, value) } as unknown as DocStore;
}

describe.runIf(DIR && PHASE === 'old')('a board with a comment on part of a picture, on the build before the switch', () => {
  it('keeps every word, picture and comment, and the part on the record, through comment edits and a push', () => {
    const made = JSON.parse(readFileSync(join(DIR!, 'made.json'), 'utf8')) as { r: string; file: string };
    const doc = new Y.Doc();
    Y.applyUpdate(doc, readFileSync(join(DIR!, 'made.bin')), 'persistence');
    const comments = new DocComments(doc, storeFor(made.r));
    comments.flush();
    const area = () => (doc.getMap('comments').get('c:part') as { area?: unknown } | undefined)?.area;
    const before = area();
    expect(before, 'the part is on the record').toBeTruthy();

    expect(comments.edit('part', 'ada', 'This collar, the soft roll, on the left.')).toMatchObject({ ok: true });
    expect(comments.create({ author: 'ada', id: 'reply-2', text: 'Yes, the left.', parentId: 'part' })).toMatchObject({ ok: true });
    comments.flush();
    const pulled = exportDocMarkdown(doc, NOTE);
    const edited = pulled.replace('The turned-back cuff.', () => 'The turned-back cuff, as worn.');
    expect(edited).not.toBe(pulled);
    expect(landPush(doc, NOTE, { base: pulled, newText: edited, force: false }, 'way-back-agent')).toMatchObject({ ok: true });
    comments.flush();

    const file = exportDocMarkdown(doc, NOTE);
    for (const picture of PICTURES) expect(file).toContain(picture);
    expect(listComments(doc).filter((row) => row.parentId === null).every((row) => row.status === 'anchored'), 'every thread still on its place').toBe(true);
    expect(area(), 'the part is still on the record').toEqual(before);
    writeFileSync(join(DIR!, 'old.bin'), Y.encodeStateAsUpdate(doc));
    writeFileSync(join(DIR!, 'old.json'), JSON.stringify({ r: made.r }));
  });
});
