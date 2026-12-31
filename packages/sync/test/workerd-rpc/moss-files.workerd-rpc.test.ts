// The note's Moss form and a push with comments through a real Durable Object call in workerd, as the REST routes make
// them: the answers cross workerd's serialization, which refuses what Node passes by reference (an object with no
// prototype, a class instance). An id such as __proto__ stays an ordinary key on the way and back.
import { env } from 'cloudflare:workers';
import { getServerByName } from 'partyserver';
import { describe, expect, it } from 'vitest';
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
  return stub;
}

describe('a note\'s Moss form through the Durable Object call', () => {
  it('is read with its comments', async () => {
    const stub = await doc('read-moss');
    const files = (await stub.mossFiles(OWNER)) as Files;
    expect(files).toMatchObject({ ok: true, text: 'Made up %%m:c1:start%%words%%m:c1:end%%.\n\nLast one.', base: 'Made up words.\n\nLast one.' });
    expect(files.ok && files.comments).toEqual({ c1: entry('existing') });
  });

  it('takes a push with comments, an id such as __proto__ among them, and answers them intact', async () => {
    const stub = await doc('push-moss');
    const first = (await stub.mossFiles(OWNER)) as Files;
    if (!first.ok) throw new Error('no files');
    const comments = JSON.parse('{"c1":' + JSON.stringify(entry('existing')) + ',"n1":' + JSON.stringify(entry('a new one')) + ',"__proto__":' + JSON.stringify(entry('odd id')) + '}') as Record<string, unknown>;
    const text = first.text.replace('Made up', '%%m:n1:start%%Made up%%m:n1:end%%').replace('Last one.', '%%m:__proto__:start%%Last one.%%m:__proto__:end%%');
    const verdict = (await stub.push({
      newText: text, baseHash: await sha256Hex(first.base), baseText: first.base, force: false, suggest: false,
      comments, baseComments: first.comments, keepsSource: false, deferNew: false,
      reviewer: { id: 'agent-1', role: 'editor' }, authorName: 'Scribe', actor: { kind: 'agent', principalId: 'agent-1', sessionId: null, shareToken: null },
    })) as Verdict;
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
});
