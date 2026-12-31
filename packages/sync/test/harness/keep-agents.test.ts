// T9.57 (docs/ARCHITECTURE.md §10.12): an agent's CLI push and a person typing in the same note. Words a person typed
// that reached the server before the push are the push's merge's to keep (packages/core/src/merge.ts): a pushed edit
// that touches them is not placed, and the push says so in its failed hunks. Words still on their way when the push
// lands are the keep rule's: they stay, in the line they were typed in, beside the push's change, and the line stays
// when the push removed it. The same words stay when the agent's change goes as a suggestion that a person accepts.
import { $getRoot, $getSelection, $isRangeSelection, type ElementNode } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../src/doc/bases.ts';
import { exportDocMarkdown } from '../../src/server-doc.ts';
import { type Opened } from './do-harness.ts';
import { type LiveClient } from './live-client.ts';
import { $textWith, AGENT, agentPush, edit, refusals, room, settle, suggestAndAccept, typeAfter, without } from './keep-harness.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const NOTE = 'Alpha beta gamma.\n\nSecond line.\n';
const WORDS = ' BEN';

/** Every copy reads the same note; it is returned. */
async function same(opened: Opened, ...clients: LiveClient[]): Promise<string> {
  const server = await opened.dobj.exportMarkdown();
  for (const client of clients) {
    const who = String(client.who.id);
    expect(refusals(client.socket), who + ' is not refused').toEqual([]);
    expect(exportDocMarkdown(client.doc), who + ' reads the server\'s note').toBe(server);
  }
  return server;
}

const failedHunks = (verdict: unknown): string[] => ((verdict as { failedHunks?: string[] }).failedHunks ?? []);

/** An agent's push of a rewrite of base, a pull from before the note changed. */
async function pushFrom(opened: Opened, base: string, newText: string) {
  return opened.dobj.push({
    newText, baseHash: await sha256Hex(base), baseText: base, force: true, suggest: false, authorName: AGENT.name,
    reviewer: { id: AGENT.id, role: 'editor' as const },
    actor: { kind: 'agent', principalId: AGENT.id, sessionId: null, shareToken: null },
  });
}

describe('a push and a person\'s words still on their way (suggestions off: a direct push)', () => {
  it('keeps the person\'s words beside the push\'s change in the same line', async () => {
    const { opened, ada, ben } = await room(NOTE);
    typeAfter(ben.editor, 'beta', WORDS);
    await ben.settle();
    expect(await agentPush(opened, (pulled) => pulled.replace('beta', 'kilo'))).toMatchObject({ ok: true, failedHunks: [] });
    await ben.up();
    await settle(ada, ben);
    await settle(ben, ada);
    const md = await same(opened, ada, ben);
    expect(md).toContain('Alpha kilo BEN gamma.');
    expect(md).toContain('Second line.');
  });

  it('keeps the person\'s words, and the line, when the push removes the whole line they are typing in', async () => {
    const { opened, ada, ben } = await room(NOTE);
    typeAfter(ben.editor, 'beta', WORDS);
    await ben.settle();
    expect(await agentPush(opened, (pulled) => without(pulled, 'Alpha beta'))).toMatchObject({ ok: true });
    await ben.up();
    await settle(ada, ben);
    await settle(ben, ada);
    const md = await same(opened, ada, ben);
    expect(md).toContain('BEN');
    expect(md).toContain('Second line.');
  });

  it('a push that touched no one\'s words lands whole', async () => {
    const { opened, ada, ben } = await room(NOTE);
    typeAfter(ben.editor, 'Second', ' BEN');
    await ben.settle();
    expect(await agentPush(opened, (pulled) => pulled.replace('beta', 'kilo'))).toMatchObject({ ok: true, failedHunks: [] });
    await ben.up();
    await settle(ada, ben);
    const md = await same(opened, ada, ben);
    expect(md).toContain('Alpha kilo gamma.');
    expect(md).toContain('Second BEN line.');
  });
});

describe('a push and a person\'s words the server already holds', () => {
  it('does not remove the line they typed in: that edit is not placed, and the push says so', async () => {
    const { opened, ada, ben } = await room(NOTE);
    const base = await opened.dobj.exportMarkdown();
    typeAfter(ben.editor, 'beta', WORDS);
    await settle(ben, ada);
    const verdict = await pushFrom(opened, base, without(base, 'Alpha beta'));
    expect(verdict).toMatchObject({ ok: true });
    expect(failedHunks(verdict).some((hunk) => hunk.includes('Alpha beta gamma.')), JSON.stringify(failedHunks(verdict))).toBe(true);
    await settle(ada, ben);
    expect(await same(opened, ada, ben)).toContain('Alpha beta BEN gamma.');
  });

  it('does not rewrite the first word of a line they typed at the start of', async () => {
    const { opened, ada, ben } = await room('Beta gamma.\n\nSecond line.\n');
    const base = await opened.dobj.exportMarkdown();
    edit(ben.editor, () => $textWith('Beta gamma.').spliceText(0, 0, 'BEN '));
    await settle(ben, ada);
    const verdict = await pushFrom(opened, base, base.replace('Beta', 'Kilo'));
    expect(failedHunks(verdict)).toHaveLength(1);
    await settle(ada, ben);
    expect(await same(opened, ada, ben)).toContain('BEN Beta gamma.');
  });
});

describe('with suggestions on: the agent\'s change goes as a suggestion that Ada accepts', () => {
  it('keeps Ben\'s words typed into the words the suggestion rewrote', async () => {
    const { opened, ada, ben } = await room(NOTE);
    typeAfter(ben.editor, 'beta', WORDS);
    await ben.settle();
    await suggestAndAccept(opened, (pulled) => pulled.replace('beta', 'kilo'));
    await ben.up();
    await settle(ada, ben);
    await settle(ben, ada);
    const md = await same(opened, ada, ben);
    expect(md).toContain('BEN');
  });

  it('a suggestion elsewhere in the note is accepted while a line holds only kept words with no text node of their own', async () => {
    const { opened, ada, ben } = await room(NOTE);
    // Ben types at the end of the first line's text; before it arrives, Ada removes that text (the line stays), so his
    // words stand in the line with no text node's map before them.
    typeAfter(ben.editor, 'gamma.', WORDS);
    await ben.settle();
    edit(ada.editor, () => {
      const line = $getRoot().getFirstChildOrThrow<ElementNode>();
      line.select(0, line.getChildrenSize());
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.removeText();
    });
    await ada.up();
    await ben.up();
    await settle(ada, ben);
    expect(await opened.dobj.exportMarkdown()).toBe(WORDS + '\n\nSecond line.');
    await suggestAndAccept(opened, (pulled) => pulled.replace('Second line.', 'Second line, changed.'));
    await settle(ada, ben);
    const md = await same(opened, ada, ben);
    expect(md).toContain('Second line, changed.');
    expect(md).toContain('BEN');
  });

  it('keeps Ben\'s words typed into the line the suggestion removed', async () => {
    const { opened, ada, ben } = await room(NOTE);
    typeAfter(ben.editor, 'beta', WORDS);
    await ben.settle();
    await suggestAndAccept(opened, (pulled) => without(pulled, 'Alpha beta'));
    await ben.up();
    await settle(ada, ben);
    await settle(ben, ada);
    const md = await same(opened, ada, ben);
    expect(md).toContain('BEN');
    expect(md).toContain('Second line.');
  });
});

// Where a person's words, still on their way, sit against the agent's change: before it or after it, only spaces
// apart, across a bold or a link boundary, at a line's end, or elsewhere in the line. Both land.
describe('a push and a person\'s words in the same line', () => {
  /** Types text at an offset of the first text node holding the needle. */
  const typeAt = (client: LiveClient, needle: string, text: string, at: 'start' | 'end') =>
    edit(client.editor, () => {
      const node = $textWith(needle);
      node.spliceText(at === 'start' ? 0 : node.getTextContentSize(), 0, text);
    });

  async function race(note: string, type: (ben: LiveClient) => void, rewrite: [string, string]) {
    const { opened, ada, ben } = await room(note);
    type(ben);
    await ben.settle();
    expect(await agentPush(opened, (pulled) => pulled.replace(rewrite[0], rewrite[1]))).toMatchObject({ ok: true });
    await ben.up();
    await settle(ada, ben);
    await settle(ben, ada);
    return same(opened, ada, ben);
  }

  const both = (label: string, note: string, type: (ben: LiveClient) => void, rewrite: [string, string], expected: string) =>
    it(label, async () => {
      expect(await race(note, type, rewrite)).toContain(expected);
    });

  both('a word typed before the rewritten one, a space apart', 'Alpha beta gamma.\n\nSecond line.\n',
    (ben) => typeAfter(ben.editor, 'Alpha', ' BEN'), ['beta', 'kilo'], 'Alpha BEN kilo gamma.');
  both('a word typed after a bold word the push rewrote, across the bold boundary', 'Alpha **beta** gamma.\n\nSecond line.\n',
    (ben) => typeAt(ben, ' gamma.', ' BEN', 'start'), ['beta', 'kilo'], 'Alpha **kilo** BEN gamma.');
  both('a word typed before a bold word the push rewrote, across the bold boundary', 'Alpha **beta** gamma.\n\nSecond line.\n',
    (ben) => typeAt(ben, 'Alpha ', 'BEN ', 'end'), ['beta', 'kilo'], 'Alpha BEN **kilo** gamma.');
  both('a word typed after a link whose words the push rewrote, across the link boundary',
    'Alpha [beta](https://example.com/a) gamma.\n\nSecond line.\n', (ben) => typeAt(ben, ' gamma.', ' BEN', 'start'), ['beta', 'kilo'], 'BEN gamma.');
  both('a word typed at the end of a line whose last word the push rewrote', 'Alpha gamma.\n\nSecond line.\n',
    (ben) => typeAt(ben, 'Alpha gamma.', ' BEN', 'end'), ['gamma.', 'delta.'], 'Alpha delta. BEN');
  both('an agent change elsewhere in the same line', 'Alpha beta gamma delta epsilon.\n\nSecond line.\n',
    (ben) => typeAfter(ben.editor, 'Alpha', ' BEN'), ['epsilon', 'kilo'], 'Alpha BEN beta gamma delta kilo.');
  // A word typed at the very start of a line whose first word the push rewrote keeps every letter, out of order
  // ("EN BKilo gamma."), as on the build before the keep rule: a later fix.
  it.todo('a word typed at the start of a line whose first word the push rewrote stays in order');
});
