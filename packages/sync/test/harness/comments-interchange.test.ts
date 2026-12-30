// The moss interchange for a notes sync (docs/design/comments.md §13): the comment list with the hash of the export it
// goes with and, asked for, that export with moss's %%m: markers placed by moss's own exporter; and a file's new
// comments anchored from their markers when the file's body is the doc's.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodePosition, liveUnits } from '@moss-multi/core/anchor-frame';
import { BLOCK_CHAR } from '@moss-multi/core/tree-anchor';
import { sha256Hex } from '../../src/doc/bases.ts';
import { openDoc, start, type Opened } from './do-harness.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const OWNER = { reviewer: { id: 'owner', role: 'owner' as const } };
const SIDECAR = {
  c1: { text: 'Too wide?', createdAt: 1_700_000_000, updatedAt: 1_700_000_000, source: 'user' },
  r1: { text: 'Narrowing it.', createdAt: 1_700_000_005, updatedAt: 1_700_000_005, source: 'agent', parentId: 'c1' },
};
const BODY = [
  'The %%m:c1:start%%collar on the coat%%m:c1:end%% is too wide, and the coat is blue.',
  '',
  '| Photo | Note |',
  '| --- | --- |',
  '| ![Hat](assets/hat.png) | brim |',
  '',
  '![Boots](assets/boots.png)',
  '',
].join('\n');
const clean = (text: string) => text.replace(/%%m:[A-Za-z0-9_,-]+:(?:start|end)%%/g, '');

async function note(): Promise<Opened> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder', ownerId: 'owner', author: 'owner', markdown: BODY, comments: SIDECAR } as never);
  return opened;
}

function textAnchor(opened: Opened, quote: string, nth = 0) {
  const { text, units } = liveUnits(opened.dobj.document);
  let at = -1;
  for (let i = 0; i <= nth; i += 1) at = text.indexOf(quote, at + 1);
  return { kind: 'text' as const, start: encodePosition(units[at], 0), end: encodePosition(units[at + quote.length - 1], -1) };
}

function pictureAnchor(opened: Opened, nth: number) {
  const { text, units } = liveUnits(opened.dobj.document);
  let at = -1;
  for (let i = 0; i <= nth; i += 1) at = text.indexOf(BLOCK_CHAR, at + 1);
  return { kind: 'block' as const, start: encodePosition(units[at], 0), end: encodePosition(units[at], -1) };
}

async function listed(opened: Opened, marked = true) {
  const result = await opened.dobj.listComments({ ...OWNER, marked });
  if (!result.ok) throw new Error('listing refused');
  return result;
}

describe('the moss interchange for a notes sync @p:tech-3', () => {
  it('lists comments with the export hash, and exports the markers where the threads are, a picture in a table keeping none', async () => {
    const opened = await note();
    const { dobj } = opened;
    expect(await dobj.createComment({ author: 'ada', id: 'second', text: 'Which coat?', anchor: textAnchor(opened, 'coat', 1) })).toMatchObject({ ok: true });
    expect(await dobj.createComment({ author: 'ada', id: 'inside', text: 'Collar only', anchor: textAnchor(opened, 'collar') })).toMatchObject({ ok: true });
    expect(await dobj.createComment({ author: 'ada', id: 'hat', text: 'The brim', anchor: pictureAnchor(opened, 0) })).toMatchObject({ ok: true });
    expect(await dobj.createComment({ author: 'ada', id: 'boots', text: 'The toe', anchor: pictureAnchor(opened, 1) })).toMatchObject({ ok: true });
    const result = await listed(opened);
    const exported = await dobj.exportMarkdown();
    expect(result.contentHash).toBe(await sha256Hex(exported));
    const marked = result.marked!;
    // Only markers are added: the words, the table and the pictures are the export's.
    expect(clean(marked).replace(/\n+/g, '\n').trimEnd()).toBe(exported.trimEnd().replace(/\n+/g, '\n'));
    expect(marked).toMatch(/%%m:(?:c1,inside|inside,c1):start%%collar%%m:(?:c1,inside|inside,c1):end%%%%m:c1:start%% on the coat%%m:c1:end%%/);
    expect(marked).toMatch(/is too wide, and the %%m:second:start%%coat%%m:second:end%% is blue/);
    expect(marked).toMatch(/%%m:boots:start%%\s*!\[Boots\]\(assets\/boots\.png\)\s*%%m:boots:end%%/);
    expect(marked).not.toContain('%%m:hat:');
    expect(marked).toContain('| ![Hat](assets/hat.png) | brim |');
    const rows = new Map(result.comments.map((row) => [row.id, row]));
    expect(rows.get('r1')).toMatchObject({ parentId: 'c1', source: 'agent', resolvedAt: null });
    // Reading the markers changed nothing.
    expect(await dobj.exportMarkdown()).toBe(exported);
    expect((await listed(opened, false)).marked).toBeUndefined();
  });

  it("anchors a file's new threads from their markers, adds replies to threads the doc holds, and leaves held ids alone", async () => {
    const opened = await note();
    const { dobj } = opened;
    const exported = await dobj.exportMarkdown();
    const markdown = exported.replace('the coat is blue', 'the %%m:a1:start%%coat is blue%%m:a1:end%%');
    const result = await dobj.importComments({
      author: 'agent-key',
      markdown,
      comments: {
        a1: { text: 'Blue is fixed.', createdAt: 1_700_000_100, updatedAt: 1_700_000_100, source: 'agent' },
        a2: { text: 'Done.', createdAt: 1_700_000_101, updatedAt: 1_700_000_101, source: 'agent', parentId: 'c1' },
        c1: { text: 'Rewritten here', createdAt: 1, updatedAt: 1, source: 'agent' },
      },
    });
    expect(result).toEqual({ ok: true, imported: expect.arrayContaining(['a1', 'a2']) });
    const rows = new Map((await listed(opened, false)).comments.map((row) => [row.id, row]));
    expect(rows.get('a1')).toMatchObject({ quote: 'coat is blue', status: 'anchored', author: 'agent-key', source: 'agent' });
    expect(rows.get('a2')).toMatchObject({ parentId: 'c1', author: 'agent-key' });
    expect(rows.get('c1')?.text).toBe('Too wide?');
  });

  it("imports no thread from markers on a body that is not the doc's", async () => {
    const opened = await note();
    const result = await opened.dobj.importComments({
      author: 'agent-key',
      markdown: 'Other words, %%m:a1:start%%entirely%%m:a1:end%%.',
      comments: { a1: { text: 'Lost?', createdAt: 1, updatedAt: 1, source: 'agent' } },
    });
    expect(result).toEqual({ ok: true, imported: [] });
    expect((await listed(opened, false)).comments.map((row) => row.id)).not.toContain('a1');
  });
  it('refuses a resolve or an edit made from a state that changed since the caller saw it', async () => {
    const opened = await note();
    const { dobj } = opened;
    expect(await dobj.resolveComment({ id: 'c1', resolved: true, by: 'user' })).toMatchObject({ ok: true });
    expect(await dobj.resolveComment({ id: 'c1', resolved: false, by: 'agent', from: false })).toMatchObject({ ok: false, status: 409 });
    expect(await dobj.resolveComment({ id: 'c1', resolved: true, by: 'agent', from: false })).toMatchObject({ ok: true });
    expect(await dobj.resolveComment({ id: 'c1', resolved: false, by: 'agent', from: true })).toMatchObject({ ok: true });
    const author = (await listed(opened, false)).comments.find((row) => row.id === 'c1')!.author as string;
    expect(await dobj.editComment({ id: 'c1', author, text: 'Narrower?', from: 'Something else' })).toMatchObject({ ok: false, status: 409 });
    expect(await dobj.editComment({ id: 'c1', author, text: 'Narrower?', from: 'Too wide?' })).toMatchObject({ ok: true });
    expect((await listed(opened, false)).comments.find((row) => row.id === 'c1')).toMatchObject({ text: 'Narrower?', resolved: false });
  });
});
