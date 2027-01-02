// The note's Moss form and a push with comments through a real Durable Object call in workerd, as the REST routes make
// them: the answers cross workerd's serialization, which refuses what Node passes by reference (an object with no
// prototype, a class instance). An id such as __proto__ stays an ordinary key on the way and back.
import { env } from 'cloudflare:workers';
import { getServerByName } from 'partyserver';
import { describe, expect, it } from 'vitest';
import { COMMENT_TEXT_MAX } from '@moss-multi/protocol/limits';
import { sha256Hex } from '../../src/doc/bases.ts';
import type { DocDO } from '../../src/doc-do.ts';

const T = 1_700_000_000;
const OWNER = { reviewer: { id: 'ada', role: 'owner' as const } };
// The stub's answers, typed as the DocDO's own: the stub's type does not narrow on ok.
type Files = Awaited<ReturnType<DocDO['mossFiles']>>;
type Verdict = Awaited<ReturnType<DocDO['push']>>;
const entry = (text: string, extra: Record<string, unknown> = {}) => ({ text, createdAt: T, updatedAt: T, source: 'user', ...extra });

async function doc(name: string) {
  const ns = (env as unknown as { DocDO: DurableObjectNamespace<DocDO> }).DocDO;
  const stub = await getServerByName(ns, name);
  await stub.create({ folderId: 'f', ownerId: 'ada', author: 'ada', markdown: 'Made up %%m:c1:start%%words%%m:c1:end%%.\n\nLast one.', comments: { c1: entry('existing') } });
  const first = (await stub.mossFiles(OWNER)) as Files;
  if (!first.ok) throw new Error('no files');
  // A push from the files first read; without comments, as an edit made in the app.
  const push = async (newText: string, comments?: Record<string, unknown>) => (await stub.push({
    newText, baseHash: await sha256Hex(first.base), baseText: first.base, force: false, suggest: false,
    ...(comments ? { comments, baseComments: first.comments, keepsSource: false, deferNew: false } : {}),
    reviewer: { id: 'agent-1', role: 'editor' }, authorName: 'Scribe', actor: { kind: 'agent', principalId: 'agent-1', sessionId: null, shareToken: null },
  })) as Verdict;
  return { stub, first, push };
}

describe('a note\'s Moss form through the Durable Object call', () => {
  it('is read with its comments', async () => {
    const { first: files } = await doc('read-moss');
    expect(files).toMatchObject({ ok: true, text: 'Made up %%m:c1:start%%words%%m:c1:end%%.\n\nLast one.', base: 'Made up words.\n\nLast one.' });
    expect(files.comments).toEqual({ c1: entry('existing') });
  });

  it('takes a push with comments, an id such as __proto__ among them, and answers them intact', async () => {
    const { stub, first, push } = await doc('push-moss');
    const comments = JSON.parse('{"c1":' + JSON.stringify(entry('existing')) + ',"n1":' + JSON.stringify(entry('a new one')) + ',"__proto__":' + JSON.stringify(entry('odd id')) + '}') as Record<string, unknown>;
    const text = first.text.replace('Made up', '%%m:n1:start%%Made up%%m:n1:end%%').replace('Last one.', '%%m:__proto__:start%%Last one.%%m:__proto__:end%%');
    const verdict = await push(text, comments);
    expect(verdict).toMatchObject({ ok: true });
    if (!verdict.ok || !verdict.moss) throw new Error('no moss');
    expect(verdict.moss.text).toBe(text);
    expect(Object.keys(verdict.moss.comments).sort()).toEqual(['__proto__', 'c1', 'n1']);
    expect(Object.hasOwn(verdict.moss.comments, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(verdict.moss.comments)).toBe(Object.prototype);
    expect(verdict.moss.comments.n1).toMatchObject({ text: 'a new one', source: 'agent' });
    const again = (await stub.mossFiles(OWNER)) as Files;
    expect(again.ok && again.text).toBe(text);
    expect(again.ok && Object.keys(again.comments).sort()).toEqual(['__proto__', 'c1', 'n1']);
  });

  it('answers held comments intact, one on words still there and one whose words are gone', async () => {
    const { first, push } = await doc('push-held');
    expect(await push(first.base.replace('\n\nLast one.', ''))).toMatchObject({ ok: true });
    const pic = entry('a picture', { imageUrl: 'assets/shot.png' });
    const long = entry('x'.repeat(COMMENT_TEXT_MAX + 1));
    const text = first.text.replace('Made up', '%%m:pic:start%%Made up%%m:pic:end%%').replace('Last one.', '%%m:long:start%%Last one.%%m:long:end%%');
    const verdict = await push(text, { ...first.comments, pic, long });
    if (!verdict.ok || !verdict.moss) throw new Error('no moss');
    expect(verdict.held).toEqual([{ id: 'pic', reason: 'picture' }, { id: 'long', reason: 'too-long' }]);
    expect(verdict.moss.text).toBe('%%m:pic:start%%Made up%%m:pic:end%% %%m:c1:start%%words%%m:c1:end%%.');
    expect(verdict.moss.comments).toEqual({ ...first.comments, pic, long: { ...long, detached: true, quote: 'Last one.' } });
  });

  it('answers a held comment with no markers intact', async () => {
    const { first, push } = await doc('push-held-unmarked');
    const comments = { ...first.comments, odd: { text: 'no times' } };
    const verdict = await push(first.text, comments);
    if (!verdict.ok || !verdict.moss) throw new Error('no moss');
    expect(verdict.held).toEqual([{ id: 'odd', reason: 'invalid' }]);
    expect(verdict.moss.text).toBe(first.text);
    expect(verdict.moss.comments).toEqual(comments);
  });
});
