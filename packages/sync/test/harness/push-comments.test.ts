// A push that carries moss's files (comments.md §13): the file's comments.json merged into the note's comments in the
// push's own write, new threads placed on the file's markers on the text that landed, and the note's files answered.
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/doc/bases.ts';
import { $createCodeNode } from '@lexical/code-core';
import { $createParagraphNode, $createTextNode, $getRoot } from 'lexical';
import { COMMENT_TEXT_MAX } from '@moss-multi/protocol/limits';
import { renderMarkers, splitMarkers } from '../../src/moss-markers.ts';
import { serverWrite } from '../../src/server-doc.ts';
import { openDoc, start } from './do-harness.ts';

const T = 1_700_000_000;
const OWNER = { reviewer: { id: 'ada', role: 'owner' as const } };
const entry = (text: string, extra: Record<string, unknown> = {}) => ({ text, createdAt: T, updatedAt: T, source: 'user', ...extra });
const BODY = 'First paragraph with words.\n\nSecond paragraph %%m:c1:start%%marked%%m:c1:end%% here.\n\n![pic](assets/a.png)\n\nLast one.';
const SIDECAR = { c1: entry('existing') };

async function note(markdown = BODY, comments: Record<string, unknown> = SIDECAR) {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'f', ownerId: 'ada', author: 'ada', markdown, comments });
  const first = await opened.dobj.mossFiles(OWNER);
  if (!first.ok) throw new Error('no files');
  let agreed = { text: first.text, base: first.base, comments: first.comments as Record<string, unknown> };
  const push = async (text: string, comments: Record<string, unknown>, extra: { opId?: string; deferNew?: boolean; keepsSource?: boolean; who?: string; base?: typeof agreed } = {}) => {
    const from = extra.base ?? agreed;
    const who = extra.who ?? 'agent-1';
    const verdict = await opened.dobj.push({
      newText: text, baseHash: await sha256Hex(from.base), baseText: from.base, force: false, suggest: false,
      comments, baseComments: from.comments, keepsSource: extra.keepsSource === true, deferNew: extra.deferNew === true,
      ...(extra.opId ? { opId: extra.opId } : {}),
      reviewer: { id: who, role: 'editor' }, authorName: 'Scribe', actor: { kind: 'agent', principalId: who, sessionId: null, shareToken: null },
    });
    if (verdict.ok && verdict.moss) agreed = { text: verdict.moss.text, base: verdict.moss.base, comments: verdict.moss.comments };
    return verdict;
  };
  const listed = async () => {
    const out = await opened.dobj.listComments(OWNER);
    return 'comments' in out ? out.comments : [];
  };
  return { opened, push, listed, agreed: () => agreed, first };
}

describe('a push carries comments', () => {
  it('answers the note in moss files: marked text, comments.json and the clean base', async () => {
    const doc = await note();
    expect(doc.first.text).toContain('%%m:c1:start%%marked%%m:c1:end%%');
    expect(doc.first.base).not.toContain('%%m:');
    expect(doc.first.contentHash).toBe(await sha256Hex(doc.first.base));
    expect(doc.first.comments).toEqual({ c1: { text: 'existing', createdAt: T, updatedAt: T, source: 'user' } });
  });

  it('adds a new thread on its markers, its reply, and one on a picture, in one write', async () => {
    const doc = await note();
    const text = doc.first.text.replace('First paragraph', '%%m:n1:start%%First paragraph%%m:n1:end%%')
      .replace('![pic](assets/a.png)', '%%m:p1:start%%\n![pic](assets/a.png)\n%%m:p1:end%%');
    const comments = { ...doc.first.comments, n1: entry('new one', { createdAt: T + 1 }), r1: entry('a reply', { parentId: 'n1', createdAt: T + 2 }), p1: entry('on the picture', { createdAt: T + 3 }) };
    const verdict = await doc.push(text, comments);
    expect(verdict).toMatchObject({ ok: true });
    const all = await doc.listed();
    expect(all.map((c) => [c.id, c.parentId, c.quote, c.status, c.author])).toEqual([
      ['c1', null, 'marked', 'anchored', 'ada'],
      ['n1', null, 'First paragraph', 'anchored', 'agent-1'],
      ['r1', 'n1', null, null, 'agent-1'],
      ['p1', null, expect.any(String), 'anchored', 'agent-1'],
    ]);
    if (!verdict.ok || !verdict.moss) throw new Error('no moss');
    expect(verdict.moss.text).toBe(text);
    expect(verdict.moss.comments.n1).toMatchObject({ text: 'new one', source: 'agent' });
    expect(verdict.moss.comments.r1).toMatchObject({ parentId: 'n1' });
  });

  it('lands markers on the same words when the text moved under them', async () => {
    const doc = await note();
    const text = 'A new opening line.\n\n' + doc.first.text.replace('Last one.', 'Last %%m:n2:start%%one%%m:n2:end%%.');
    expect(await doc.push(text, { ...doc.first.comments, n2: entry('moved') })).toMatchObject({ ok: true });
    expect((await doc.listed()).find((c) => c.id === 'n2')).toMatchObject({ quote: 'one', status: 'anchored' });
  });

  it('carries markers onto the text that landed when the note changed since the file was read', async () => {
    const doc = await note();
    const base = doc.agreed();
    const other = await doc.opened.dobj.push({
      newText: 'Written in the app first.\n\n' + base.base.replace('Last one.', 'Last one, the app says.'), baseHash: await sha256Hex(base.base), baseText: base.base,
      force: false, suggest: false, reviewer: { id: 'ada', role: 'owner' }, authorName: 'Ada', actor: { kind: 'user', principalId: 'ada', sessionId: null, shareToken: null },
    });
    expect(other).toMatchObject({ ok: true });
    const text = doc.first.text.replace('First paragraph with words', 'First paragraph with %%m:n3:start%%words%%m:n3:end%%');
    const verdict = await doc.push(text, { ...base.comments, n3: entry('on words') }, { base });
    expect(verdict).toMatchObject({ ok: true });
    expect((await doc.listed()).find((c) => c.id === 'n3')).toMatchObject({ quote: 'words', status: 'anchored' });
    expect(verdict.ok && verdict.moss?.text).toContain('Written in the app first.\n\nFirst paragraph with %%m:n3:start%%words%%m:n3:end%%');
  });

  it('resolves, edits its own comment, and keeps both words when both sides changed one', async () => {
    const doc = await note();
    const added = doc.first.text.replace('First paragraph', '%%m:n1:start%%First paragraph%%m:n1:end%%');
    expect(await doc.push(added, { ...doc.first.comments, n1: entry('mine') })).toMatchObject({ ok: true });
    const agreed = doc.agreed();
    expect(await doc.opened.dobj.editComment({ id: 'c1', author: 'ada', text: 'ada changed it' })).toMatchObject({ ok: true });
    const comments = { ...agreed.comments, c1: entry('agent changed it', { resolvedAt: T + 5, resolvedBy: 'agent' }), n1: entry('mine, edited') };
    const verdict = await doc.push(added, comments);
    expect(verdict).toMatchObject({ ok: true });
    const all = await doc.listed();
    expect(all.find((c) => c.id === 'c1')).toMatchObject({ text: 'ada changed it', resolved: true });
    expect(all.find((c) => c.parentId === 'c1')).toMatchObject({ text: 'agent changed it', author: 'agent-1' });
    expect(all.find((c) => c.id === 'n1')).toMatchObject({ text: 'mine, edited' });
    // Sent again under a new op id, nothing more is added.
    const again = await doc.push(added, comments, { base: agreed });
    expect(again).toMatchObject({ ok: true });
    expect((await doc.listed()).length).toBe(all.length);
  });

  it('keeps a deletion, and the words the file changed on it as a new thread on the same passage or detached', async () => {
    const doc = await note();
    expect(await doc.opened.dobj.deleteComment({ id: 'c1', author: 'ada', scope: 'thread' })).toMatchObject({ ok: true });
    const verdict = await doc.push(doc.first.text, { c1: entry('edited in the file'), r9: entry('a reply under it', { parentId: 'c1', createdAt: T + 1 }) });
    expect(verdict).toMatchObject({ ok: true });
    const all = await doc.listed();
    expect(all.some((c) => c.id === 'c1')).toBe(false);
    expect(all.map((c) => [c.text, c.quote, c.status])).toEqual([
      ['edited in the file', 'marked', 'anchored'],
      ['a reply under it', 'marked', 'anchored'],
    ]);
    if (!verdict.ok || !verdict.moss) throw new Error('no moss');
    // Gone from the text too: the words are kept detached, with the passage they were on; one with no markers has none.
    const gone = await doc.push(verdict.moss.text.replace(/Second paragraph.*here\./, 'Second paragraph.'), { ...verdict.moss.comments, x: entry('x') });
    expect(gone).toMatchObject({ ok: true });
    if (!gone.ok || !gone.moss) throw new Error('no moss');
    expect(Object.values(gone.moss.comments).filter((c) => c.detached).map((c) => [c.text, c.quote])).toEqual([
      ['edited in the file', 'marked'], ['a reply under it', 'marked'], ['x', undefined],
    ]);
  });

  it('resolves a thread the file dropped and deletes its own dropped reply; an empty file drops nothing', async () => {
    const doc = await note();
    const added = doc.first.text.replace('First paragraph', '%%m:n1:start%%First paragraph%%m:n1:end%%');
    const comments = { ...doc.first.comments, n1: entry('mine'), r1: entry('my reply', { parentId: 'n1', createdAt: T + 1 }), r2: entry('her reply', { parentId: 'c1', createdAt: T + 2 }) };
    expect(await doc.push(added, comments)).toMatchObject({ ok: true });
    const agreed = doc.agreed();
    // An empty comments.json is not a deletion: nothing changes, and the answer has every comment.
    const empty = await doc.push(agreed.text, {}, { base: agreed });
    expect(empty.ok && Object.keys(empty.moss?.comments ?? {}).sort()).toEqual(['c1', 'n1', 'r1', 'r2']);
    expect((await doc.listed()).filter((c) => c.resolved)).toEqual([]);
    // Dropped from the file: the thread c1 is resolved and kept with its reply r2; the pusher's reply r1 alone is deleted.
    const { c1: _c1, r2: _r2, r1: _r1, ...rest } = agreed.comments;
    void _c1; void _r2; void _r1;
    expect(await doc.push(agreed.text, rest, { base: agreed })).toMatchObject({ ok: true });
    const all = await doc.listed();
    expect(all.map((c) => [c.id, c.resolved])).toEqual([['c1', true], ['r2', false], ['n1', false]]);
  });

  it('leaves a dropped thread the note changed since, and a dropped reply someone else wrote', async () => {
    const doc = await note();
    const agreed = doc.agreed();
    expect(await doc.opened.dobj.createComment({ author: 'ada', id: 'r9', text: 'hers', parentId: 'c1' })).toMatchObject({ ok: true });
    const withReply = await doc.push(agreed.text, { c1: entry('existing'), x: entry('x') }, { base: agreed });
    expect(withReply).toMatchObject({ ok: true });
    expect((await doc.listed()).map((c) => [c.id, c.resolved])).toEqual([['c1', false], ['r9', false], [expect.stringMatching(/^x$/), false]]);
    const next = doc.agreed();
    expect(await doc.push(next.text, { c1: entry('existing') }, { base: next })).toMatchObject({ ok: true });
    const all = await doc.listed();
    expect(all.find((c) => c.id === 'r9'), "her reply, dropped from the file, stays").toBeDefined();
    expect(all.find((c) => c.id === 'x')).toMatchObject({ resolved: true });
  });

  it('with deferNew, makes no new thread and leaves it for the push with markers', async () => {
    const doc = await note();
    const verdict = await doc.push(doc.first.base, { ...doc.first.comments, n1: entry('later') }, { deferNew: true });
    expect(verdict).toMatchObject({ ok: true });
    expect((await doc.listed()).map((c) => c.id)).toEqual(['c1']);
  });

  it('answers a replay with the files only while the note is as that push left it', async () => {
    const doc = await note();
    const base = doc.agreed();
    const text = doc.first.text.replace('Last one.', 'Last one, longer.');
    const first = await doc.push(text, doc.first.comments, { opId: 'op-comments-1', base });
    expect(first).toMatchObject({ ok: true, moss: { text } });
    expect(await doc.push(text, doc.first.comments, { opId: 'op-comments-1', base })).toMatchObject({ ok: true, moss: { text } });
    await doc.opened.dobj.createComment({ author: 'ada', id: 'late', text: 'unrelated', parentId: 'c1' });
    expect(await doc.push(text, doc.first.comments, { opId: 'op-comments-1', base })).toMatchObject({ ok: true, moss: { text } });
    const other = await note();
    await other.push(other.first.text.replace('Last one.', 'Changed.'), other.first.comments, { opId: 'op-2', base: other.agreed() });
    const after = other.agreed();
    await other.push(after.base.replace('Changed.', 'Changed again.'), after.comments);
    const replay = await other.push(other.first.text.replace('Last one.', 'Changed.'), other.first.comments, { opId: 'op-2', base: { text: other.first.text, base: other.first.base, comments: other.first.comments } });
    expect(replay).toMatchObject({ ok: true });
    expect(replay.ok && replay.moss).toBeFalsy();
  });

  it("keeps the file's source only for the pusher it is kept for", async () => {
    const doc = await note();
    const text = doc.first.text.replace('First paragraph', '%%m:n1:start%%First paragraph%%m:n1:end%%');
    const verdict = await doc.push(text, { ...doc.first.comments, n1: entry('hers') }, { keepsSource: true });
    expect(verdict.ok && verdict.moss?.comments.n1).toMatchObject({ source: 'user' });
  });

  it('refuses comments with a suggestion, and a push whose comments cannot fit lands nothing', async () => {
    const doc = await note();
    const suggest = await doc.opened.dobj.push({
      newText: doc.first.text, baseHash: await sha256Hex(doc.first.base), force: false, suggest: true, comments: {},
      reviewer: { id: 'agent-1', role: 'editor' }, authorName: 'Scribe',
    });
    expect(suggest).toMatchObject({ ok: false, status: 400 });
    const many = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`m${i}`, entry('x'.repeat(200))]));
    const before = await doc.opened.dobj.exportMarkdown();
    const refused = await doc.push(doc.first.text.replace('Last one.', 'Last one changed.'), many);
    expect(refused).toMatchObject({ ok: false });
    expect(await doc.opened.dobj.exportMarkdown()).toBe(before);
  });
});

describe('what a push with comments never loses or misplaces', () => {
  /** A push by ada, the note's person, of text changed in the app meanwhile. */
  const appPush = async (doc: Awaited<ReturnType<typeof note>>, change: (text: string) => string) => {
    const before = await doc.opened.dobj.exportMarkdown();
    return doc.opened.dobj.push({
      newText: change(before), baseHash: await sha256Hex(before), baseText: before, force: false, suggest: false,
      reviewer: { id: 'ada', role: 'owner' }, authorName: 'Ada', actor: { kind: 'user', principalId: 'ada', sessionId: null, shareToken: null },
    });
  };

  it('detaches a new thread whose picture or word changed meanwhile, never moving it to the other one', async () => {
    const doc = await note('The cat sat here.\n\n![pic](assets/a.png)\n\nEnd.', {});
    const base = doc.agreed();
    expect(await appPush(doc, (text) => text.replace('a.png', 'b.png').replace('cat', 'car'))).toMatchObject({ ok: true });
    const text = base.text.replace('cat', '%%m:w1:start%%cat%%m:w1:end%%').replace('![pic](assets/a.png)', '%%m:p1:start%%\n![pic](assets/a.png)\n%%m:p1:end%%');
    const verdict = await doc.push(text, { w1: entry('on the cat'), p1: entry('on picture a') }, { base });
    expect(verdict).toMatchObject({ ok: true });
    expect((await doc.listed()).map((c) => [c.id, c.status, c.quote]).sort()).toEqual([['p1', 'orphaned', '![pic](assets/a.png)'], ['w1', 'orphaned', 'cat']]);
    expect(verdict.ok && verdict.moss?.text).not.toContain('%%m:');
  });

  it('keeps marker-shaped text typed in code and for comments the file does not name, pushed back unchanged', async () => {
    const doc = await note('Start.', {});
    // Typed in the app: a code span, a code block, and plain words that look like markers.
    serverWrite(doc.opened.dobj.document, 'typed', () => {
      const span = $createTextNode('%%m:c1:start%%x%%m:c1:end%%').toggleFormat('code');
      const block = $createCodeNode().append($createTextNode('%%m:c1:start%%in code%%m:c1:end%%'));
      const plain = $createParagraphNode().append($createTextNode('An %%m:zz:start%%example%%m:zz:end%% too.'));
      $getRoot().append($createParagraphNode().append($createTextNode('Write '), span, $createTextNode(' to mark.')), block, plain);
    });
    const before = await doc.opened.dobj.exportMarkdown();
    expect(before.match(/%%m:/g)?.length, 'the typed markers are text in the note').toBe(6);
    const files = await doc.opened.dobj.mossFiles(OWNER);
    if (!files.ok) throw new Error('no files');
    const verdict = await doc.push(files.text, { c1: entry('a real one') }, { base: { text: files.text, base: files.base, comments: {} } });
    expect(verdict).toMatchObject({ ok: true });
    expect(await doc.opened.dobj.exportMarkdown()).toBe(before);
  });

  it('leaves what it cannot take as it is, names it, and lands the rest', async () => {
    const doc = await note(BODY, { ...SIDECAR, c2: entry('second') });
    const agreed = doc.agreed();
    const long = entry('x'.repeat(COMMENT_TEXT_MAX + 1));
    const text = agreed.text.replace('Last one.', '%%m:n1:start%%Last one.%%m:n1:end%%').replace('First paragraph', '%%m:pic:start%%First paragraph%%m:pic:end%%');
    const comments = {
      c1: long, c2: { text: 'no times' }, n1: entry('lands'),
      pic: { ...entry(''), imageUrl: 'assets/shot.png' }, c3: { ...entry('with a picture'), imageUrls: ['assets/b.png'] },
    };
    const verdict = await doc.push(text, comments, { base: agreed });
    expect(verdict).toMatchObject({ ok: true });
    if (!verdict.ok) throw new Error('refused');
    expect(verdict.held).toEqual([{ id: 'c1', reason: 'too-long' }, { id: 'c2', reason: 'invalid' }, { id: 'pic', reason: 'picture' }, { id: 'c3', reason: 'picture' }]);
    const all = await doc.listed();
    // c1 keeps its words on the server; c2 was never on it (it had no markers when the note was made), nor is it now.
    expect(all.map((c) => [c.id, c.text, c.resolved])).toEqual([['c1', 'existing', false], ['n1', 'lands', false]]);
    // Writing the answer back keeps the file's own entries for what was held.
    expect(verdict.moss?.comments).toMatchObject({ c1: long, c2: { text: 'no times' }, pic: { imageUrl: 'assets/shot.png' }, c3: { imageUrls: ['assets/b.png'] }, n1: { text: 'lands' } });
  });

  it('answers a held comment with its markers, on words, on a picture and over another comment, and the same text when nothing changed', async () => {
    const doc = await note();
    const agreed = doc.agreed();
    const base = agreed.base;
    const own = splitMarkers(agreed.text, (id) => id === 'c1');
    expect(own.clean).toBe(base);
    const at = (words: string) => ({ from: base.indexOf(words), to: base.indexOf(words) + words.length });
    // A picture comment on words, one on the photo, one over c1's words: none of them the server can take.
    const text = renderMarkers(base, [
      { id: 'w1', ...at('First paragraph'), block: false },
      { id: 'c1', ...at('marked'), block: false },
      { id: 'ov', ...at('paragraph marked'), block: false },
      { id: 'ph', ...at('![pic](assets/a.png)'), block: true },
    ].sort((a, b) => a.from - b.from || b.to - a.to));
    expect(text).toContain('%%m:ph:start%%\n![pic](assets/a.png)\n%%m:ph:end%%');
    const pic = (words: string) => entry(words, { imageUrl: 'assets/shot.png' });
    const comments = { ...agreed.comments, w1: pic('on words'), ph: pic('on the photo'), ov: pic('over c1') };
    const verdict = await doc.push(text, comments, { base: agreed });
    if (!verdict.ok || !verdict.moss) throw new Error('refused');
    expect(verdict.held?.map((h) => h.id).sort()).toEqual(['ov', 'ph', 'w1']);
    expect(verdict.moss.text, 'the answer keeps every held comment where the file has it').toBe(text);
    expect(verdict.moss.comments).toEqual(comments);
    // Sent again with nothing changed: the same text and files.
    const again = await doc.push(text, comments, { base: { text: verdict.moss.text, base: verdict.moss.base, comments: verdict.moss.comments } });
    if (!again.ok || !again.moss) throw new Error('refused');
    expect(again.moss.text).toBe(text);
    expect(again.moss.comments).toEqual(comments);
  });

  it('keeps a held comment whose words the app removed meanwhile, detached with its words', async () => {
    const doc = await note();
    const agreed = doc.agreed();
    const text = agreed.text.replace('First paragraph', '%%m:w1:start%%First paragraph%%m:w1:end%%')
      .replace('![pic](assets/a.png)', '%%m:ph:start%%\n![pic](assets/a.png)\n%%m:ph:end%%');
    expect(await appPush(doc, (t) => t.replace('First paragraph with words.\n\n', ''))).toMatchObject({ ok: true });
    const pic = (words: string) => entry(words, { imageUrl: 'assets/shot.png' });
    const verdict = await doc.push(text, { ...agreed.comments, w1: pic('on words'), ph: pic('on the photo') }, { base: agreed });
    if (!verdict.ok || !verdict.moss) throw new Error('refused');
    expect(verdict.moss.text).not.toContain('First paragraph');
    expect(verdict.moss.text).not.toContain('%%m:w1');
    expect(verdict.moss.text).toContain('%%m:ph:start%%\n![pic](assets/a.png)\n%%m:ph:end%%');
    expect(verdict.moss.text).toContain('%%m:c1:start%%marked%%m:c1:end%%');
    expect(verdict.moss.comments.w1).toEqual({ ...pic('on words'), detached: true, quote: 'First paragraph' });
    expect(verdict.moss.comments.ph).toEqual(pic('on the photo'));
  });

  it('takes a second fixed id when the first keeps other words, and adds nothing when sent again', async () => {
    const doc = await note();
    const agreed = doc.agreed();
    await doc.opened.dobj.editComment({ id: 'c1', author: 'ada', text: 'ada once' });
    expect(await doc.push(agreed.text, { c1: entry('agent words') }, { base: agreed })).toMatchObject({ ok: true });
    const kept = (await doc.listed()).find((c) => c.parentId === 'c1')!;
    // The kept reply's words are changed in the app, then the same conflict comes again.
    await doc.opened.dobj.editComment({ id: kept.id, author: 'agent-1', text: 'changed in the app' });
    await doc.opened.dobj.editComment({ id: 'c1', author: 'ada', text: 'ada twice' });
    const again = { c1: entry('agent words') };
    expect(await doc.push(agreed.text, again, { base: agreed })).toMatchObject({ ok: true });
    const replies = (await doc.listed()).filter((c) => c.parentId === 'c1');
    expect(replies.map((c) => c.text)).toEqual(['changed in the app', 'agent words']);
    expect(await doc.push(agreed.text, again, { base: agreed })).toMatchObject({ ok: true });
    expect((await doc.listed()).filter((c) => c.parentId === 'c1').length).toBe(2);
  });

  it("reads moss deleting a thread's first comment as such, and keeps both", async () => {
    const doc = await note();
    const agreed = doc.agreed();
    const reply = entry('the first reply', { parentId: 'c1', createdAt: T + 5, updatedAt: T + 5 });
    expect(await doc.push(agreed.text, { ...agreed.comments, r1: reply })).toMatchObject({ ok: true });
    const next = doc.agreed();
    // Moss: c1's first comment deleted, its first reply moved up under c1's id.
    const promoted = { c1: { text: 'the first reply', createdAt: T + 5, updatedAt: T + 5, source: 'agent' } };
    expect(await doc.push(next.text, promoted, { base: next })).toMatchObject({ ok: true });
    expect((await doc.listed()).map((c) => [c.id, c.text, c.resolved])).toEqual([['c1', 'existing', false], ['r1', 'the first reply', false]]);
  });

  it('keeps a detached comment in an empty note, with its words, in the list', async () => {
    const doc = await note('', {});
    const verdict = await doc.push('', { d1: entry('about words now gone', { quote: 'the gone words' }) });
    expect(verdict).toMatchObject({ ok: true });
    expect(await doc.listed()).toMatchObject([{ id: 'd1', status: 'orphaned', quote: 'the gone words' }]);
    expect(verdict.ok && verdict.moss?.comments.d1).toMatchObject({ detached: true, quote: 'the gone words' });
  });

  it('takes __proto__ as an ordinary id', async () => {
    const doc = await note();
    const comments = JSON.parse(`{"c1": ${JSON.stringify(SIDECAR.c1)}, "__proto__": ${JSON.stringify(entry('odd id'))}}`) as Record<string, unknown>;
    const verdict = await doc.push(doc.first.text.replace('Last one.', '%%m:__proto__:start%%Last one.%%m:__proto__:end%%'), comments);
    expect(verdict).toMatchObject({ ok: true });
    expect(verdict.ok && Object.hasOwn(verdict.moss!.comments, '__proto__')).toBe(true);
    expect((await doc.listed()).find((c) => c.id === '__proto__')).toMatchObject({ status: 'anchored', quote: 'Last one.' });
    expect(verdict.ok && JSON.stringify(verdict.moss!.comments)).toContain('"__proto__":{"text":"odd id"');
  });

  it('remembers a push that changed nothing, so sent again after an edit it adds nothing', async () => {
    const doc = await note();
    const agreed = doc.agreed();
    await doc.opened.dobj.editComment({ id: 'c1', author: 'ada', text: 'both said this' });
    const same = { c1: entry('both said this') };
    expect(await doc.push(agreed.text, same, { base: agreed, opId: 'op-noop-1' })).toMatchObject({ ok: true });
    await doc.opened.dobj.editComment({ id: 'c1', author: 'ada', text: 'then ada changed it' });
    expect(await doc.push(agreed.text, same, { base: agreed, opId: 'op-noop-1' })).toMatchObject({ ok: true });
    expect((await doc.listed()).map((c) => c.text)).toEqual(['then ada changed it']);
  });

  it('refuses a file with more marker pairs than the note can hold comments, landing nothing', async () => {
    const doc = await note();
    const before = await doc.opened.dobj.exportMarkdown();
    const flood = doc.first.text + '\n\n' + Array.from({ length: 4_001 }, () => '%%m:n1:start%%a%%m:n1:end%%').join(' ');
    expect(await doc.push(flood, { ...doc.first.comments, n1: entry('one') })).toMatchObject({ ok: false, status: 413 });
    expect(await doc.opened.dobj.exportMarkdown()).toBe(before);
  });

  it('anchors on words after a table and a code block, read with no replica', async () => {
    const doc = await note('| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```js\nconst x = 1;\n```\n\nWords after them.', {});
    const verdict = await doc.push(doc.first.text.replace('after them', '%%m:t1:start%%after them%%m:t1:end%%'), { t1: entry('after') });
    expect(verdict).toMatchObject({ ok: true });
    expect(await doc.listed()).toMatchObject([{ id: 't1', status: 'anchored', quote: 'after them' }]);
  });

  it('names the comments it made, for the bell, and not in a replay', async () => {
    const doc = await note();
    const text = doc.first.text;
    const comments = { ...doc.first.comments, r1: entry('a reply', { parentId: 'c1', createdAt: T + 1 }) };
    const first = await doc.push(text, comments, { opId: 'op-bell-1' });
    expect(first).toMatchObject({ ok: true, created: [{ id: 'r1', text: 'a reply', rootAuthor: 'ada' }] });
    const replay = await doc.push(text, comments, { opId: 'op-bell-1', base: { text: doc.first.text, base: doc.first.base, comments: doc.first.comments } });
    expect(replay.ok && replay.created).toBeUndefined();
  });
});
