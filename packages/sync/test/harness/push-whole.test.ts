// A push against the note as it is lands whole (A§17): a section moved, the note rewritten, most of it deleted. The
// note as it was is kept as a version first, and a comment whose words moved or went stays readable, orphaned. A push
// that merges with edits made since its base keeps the degenerate guard. Every push and create carries an op id: sent
// again under it, the stored answer comes back and nothing lands twice; a create that stopped part way says so, and
// sent again it is finished.
import { describe, expect, it } from 'vitest';
import { DocDO } from '../../src/doc-do.ts';
import type { ProjectionTarget } from '../../src/doc/projections.ts';
import { sha256Hex } from '../../src/doc/bases.ts';
import { openDoc, start } from './do-harness.ts';

const AGENT = { id: 'agent-1', name: 'Scribe' };
const OWNER = { reviewer: { id: 'ada', role: 'owner' as const } };
const section = (head: string, n: number) => `## ${head}\n\n` + Array.from({ length: n }, (_, i) => `${head} paragraph ${i} with some words in it.`).join('\n\n');
const BODY = [
  section('Alpha', 3), '- one item\n- two item\n- three item', section('Bravo', 3), '```js\nconst x = 1;\n```',
  `${section('Charlie', 2)}\n\nCharlie has a %%m:c1:start%%marked phrase%%m:c1:end%% here.`, '| a | b |\n| --- | --- |\n| 1 | 2 |', section('Delta', 3),
].join('\n\n');
const SIDECAR = { c1: { text: 'a comment', createdAt: 1_700_000_000, updatedAt: 1_700_000_000, source: 'user' } };

async function note(markdown = BODY) {
  const opened = await start(openDoc());
  const created = await opened.dobj.create({ folderId: 'f', ownerId: 'ada', author: 'ada', markdown, comments: SIDECAR });
  const push = async (base: string, newText: string, extra: { opId?: string; suggest?: boolean; who?: string } = {}) => opened.dobj.push({
    newText, baseHash: await sha256Hex(base), baseText: base, force: false, ...(extra.opId ? { opId: extra.opId } : {}), suggest: extra.suggest === true,
    reviewer: { id: extra.who ?? AGENT.id, role: 'editor' }, authorName: AGENT.name,
    actor: { kind: 'agent', principalId: extra.who ?? AGENT.id, sessionId: null, shareToken: null },
  });
  /** Whether a saved version holds exactly `markdown`. */
  const kept = async (markdown: string) => {
    const listed = await opened.dobj.listVersions(OWNER);
    for (const version of 'versions' in listed ? listed.versions : []) {
      const one = await opened.dobj.getVersion({ id: version.id, ...OWNER });
      if ('version' in one && one.version.markdown === markdown) return true;
    }
    return false;
  };
  const comment = async () => {
    const listed = await opened.dobj.listComments(OWNER);
    return 'comments' in listed ? listed.comments.map((c) => ({ text: c.text, status: c.status })) : [];
  };
  return { opened, created, push, kept, comment, now: () => opened.dobj.exportMarkdown() };
}

/** The markdown with the section headed `from` moved to just before the one headed `before`. */
function move(text: string, from: string, before: string): string {
  const start = text.indexOf(`## ${from}`);
  const end = text.indexOf('\n\n## ', start + 3);
  const block = text.slice(start, end < 0 ? text.length : end);
  const rest = text.slice(0, start).replace(/\n\n$/, '') + (end < 0 ? '' : text.slice(end));
  const at = rest.indexOf(`## ${before}`);
  return `${rest.slice(0, at)}${block}\n\n${rest.slice(at)}`;
}

describe('a push against the note as it is lands whole', () => {
  it('moves a section that holds a comment: the note reads as pushed, the note before is a version, the comment is orphaned', async () => {
    const doc = await note();
    const next = move(doc.created, 'Charlie', 'Alpha');
    expect(await doc.push(doc.created, next)).toMatchObject({ ok: true, failedHunks: [] });
    expect(await doc.now()).toBe(next);
    expect(await doc.kept(doc.created), 'the note as it was is a version').toBe(true);
    expect(await doc.comment()).toEqual([{ text: 'a comment', status: 'orphaned' }]);
  });

  it('moves a section across a code block and a table; a comment elsewhere keeps its place', async () => {
    const doc = await note();
    const next = move(doc.created, 'Delta', 'Bravo');
    expect(await doc.push(doc.created, next)).toMatchObject({ ok: true });
    expect(await doc.now()).toBe(next);
    expect(await doc.kept(doc.created)).toBe(true);
    expect(await doc.comment()).toEqual([{ text: 'a comment', status: 'anchored' }]);
  });

  it('rewrites the whole note, and deletes 90% of it', async () => {
    const rewrite = await note();
    const next = `## Rewritten\n\n${Array.from({ length: 10 }, (_, i) => `Entirely new text ${i}.`).join('\n\n')}`;
    expect(await rewrite.push(rewrite.created, next)).toMatchObject({ ok: true });
    expect(await rewrite.now()).toBe(next);
    expect(await rewrite.kept(rewrite.created)).toBe(true);
    expect(await rewrite.comment()).toEqual([{ text: 'a comment', status: 'orphaned' }]);

    const cut = await note();
    const paragraphs = cut.created.split('\n\n');
    const left = paragraphs.slice(0, Math.round(paragraphs.length * 0.1)).join('\n\n');
    expect(await cut.push(cut.created, left)).toMatchObject({ ok: true });
    expect(await cut.now()).toBe(left);
    expect(await cut.kept(cut.created)).toBe(true);
  });

  it('moves a section nobody touched while another section changed on the server, and keeps the note as it was before the move', async () => {
    const doc = await note();
    const peer = doc.created.replace('Bravo paragraph 1 with', 'Bravo paragraph 1 peer edit with');
    expect(await doc.push(doc.created, peer, { who: 'agent-2' })).toMatchObject({ ok: true });
    const before = await doc.now();
    expect(await doc.push(doc.created, move(doc.created, 'Delta', 'Alpha'))).toMatchObject({ ok: true });
    expect(await doc.now(), 'the move, with the other edit in it').toBe(move(peer, 'Delta', 'Alpha'));
    expect(await doc.kept(before), 'the version holds the note just before the move').toBe(true);
  });

  it('still refuses a push that deletes most of a note edited since its base', async () => {
    const doc = await note();
    await doc.push(doc.created, doc.created.replace('Bravo paragraph 1 with', 'Bravo paragraph 1 peer edit with'), { who: 'agent-2' });
    const edited = await doc.now();
    expect(await doc.push(doc.created, doc.created.split('\n\n').slice(0, 2).join('\n\n'))).toMatchObject({ ok: false, reason: 'degenerate' });
    expect(await doc.now()).toBe(edited);
  });
});

describe('op ids', () => {
  it('answers a push sent again under its op id as it was first answered, and lands it once', async () => {
    const doc = await note();
    const next = doc.created.replace('Alpha paragraph 0', 'Alpha paragraph zero');
    const first = await doc.push(doc.created, next, { opId: 'push-op-0001' });
    expect(first).toMatchObject({ ok: true });
    const later = (await doc.now()).replace('Delta paragraph 2', 'Delta paragraph two');
    await doc.push(await doc.now(), later, { who: 'agent-2' });
    expect(await doc.push(doc.created, next, { opId: 'push-op-0001' })).toEqual(first);
    expect(await doc.now(), 'nothing landed again').toBe(later);
  });

  it('records a suggestion once, however often it is sent', async () => {
    const doc = await note();
    const next = doc.created.replace('Bravo paragraph 2', 'Bravo paragraph two');
    const first = await doc.push(doc.created, next, { opId: 'suggest-op-01', suggest: true });
    expect(first).toMatchObject({ ok: true, suggestionId: expect.any(String) });
    expect(await doc.push(doc.created, next, { opId: 'suggest-op-01', suggest: true })).toEqual(first);
    const open = await doc.opened.dobj.listSuggestions(OWNER as never);
    expect('suggestions' in open ? open.suggestions.length : open, 'one open suggestion').toBe(1);
  });

  it('refuses an op id used for another request or by someone else, and stores no refusal', async () => {
    const doc = await note();
    const next = doc.created.replace('Alpha paragraph 0', 'Alpha paragraph zero');
    await doc.push(doc.created, next, { opId: 'push-op-0002' });
    expect(await doc.push(doc.created, `${next}\n\nMore.`, { opId: 'push-op-0002' })).toEqual({ ok: false, status: 409, reason: 'op-reused' });
    expect(await doc.push(doc.created, next, { opId: 'push-op-0002', who: 'agent-2' })).toEqual({ ok: false, status: 409, reason: 'op-reused' });
    // A refused push changed nothing: sent again, it runs again.
    const now = await doc.now();
    const cut = now.split('\n\n').slice(0, 2).join('\n\n');
    await doc.push(doc.created, doc.created.replace('Delta paragraph 0', 'Delta paragraph zero'), { who: 'agent-2' });
    expect(await doc.push(now, cut, { opId: 'push-op-0003' })).toMatchObject({ ok: false, reason: 'degenerate' });
    expect(await doc.push(now, cut, { opId: 'push-op-0003' })).toMatchObject({ ok: false, reason: 'degenerate' });
  });
});

describe('a create that stopped part way', () => {
  let failing = true;
  class StoppingDocDO extends DocDO {
    static override projectionTarget = (): ProjectionTarget => ({
      title: async () => {
        if (failing) throw new Error('the projection write failed');
      },
      touch: async () => undefined,
      commented: async () => undefined,
    });
  }

  it('is partial until it is sent again, which finishes it with the note and its comment once; its op id answers after', async () => {
    const opened = await start(openDoc(undefined, StoppingDocDO as never));
    expect(await opened.dobj.createState()).toEqual({ state: 'empty', opId: null });
    const input = { folderId: 'f', ownerId: 'ada', author: 'ada', title: 'A title', markdown: 'One %%m:c1:start%%line%%m:c1:end%%.\n\nTwo line.\n', comments: SIDECAR, opId: 'create-op-01' };
    failing = true;
    await expect(opened.dobj.create(input)).rejects.toThrow('the projection write failed');
    expect((await opened.dobj.createState()).state).toBe('partial');
    failing = false;
    const made = await opened.dobj.create(input);
    expect(made).toBe('One line.\n\nTwo line.');
    expect(await opened.dobj.exportMarkdown(), 'the note once').toBe(made);
    const comments = await opened.dobj.listComments(OWNER);
    expect('comments' in comments ? comments.comments.map((c) => c.text) : comments, 'its comment once').toEqual(['a comment']);
    expect(await opened.dobj.createState()).toEqual({ state: 'created', opId: 'create-op-01' });
    expect(await opened.dobj.createdUnder('create-op-01')).toEqual({ content: made });
    expect(await opened.dobj.createdUnder('create-op-02')).toBeNull();
  });
});
