// T9.57 (docs/ARCHITECTURE.md §10.12, doc/agent-writes.ts): an agent's write names only what the server held when it
// ran. Where an agent's CLI push rewrote words a person was typing at the same time (the person typed against
// characters the push deleted), the person's words stay, the push's change in that block is taken back, and the
// agent's next push returns a failed hunk saying it was not placed. The same words stay when the agent's change goes
// as a suggestion that a person accepts, and when suggestions are off (a direct push).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { exportDocMarkdown } from '../../src/server-doc.ts';
import { type Opened } from './do-harness.ts';
import { type LiveClient } from './live-client.ts';
import { $textWith, agentPush, edit, editorText, refusals, room, settle, suggestAndAccept, typeAfter, without } from './keep-harness.ts';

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
    expect(refusals(client.socket), `${who} is not refused`).toEqual([]);
    expect(exportDocMarkdown(client.doc), `${who} reads the server's note`).toBe(server);
  }
  return server;
}

const failedHunks = (verdict: unknown): string[] => ((verdict as { failedHunks?: string[] }).failedHunks ?? []);

/** The text of every deleted item the doc still holds whole (not collected to a placeholder). */
function heldDeletedText(doc: Y.Doc): string {
  let text = '';
  for (const structs of doc.store.clients.values()) {
    for (const struct of structs) if (struct instanceof Y.Item && struct.deleted && struct.content instanceof Y.ContentString) text += struct.content.str;
  }
  return text;
}

describe('a push that rewrote words a person was typing at the same time (suggestions off: a direct push)', () => {
  it('keeps the person\'s words, takes the push\'s change in that block back, and tells the agent on its next push', async () => {
    const { opened, ada, ben } = await room(NOTE);
    typeAfter(ben.editor, 'beta', WORDS);
    await ben.settle();
    expect(await agentPush(opened, (pulled) => pulled.replace('beta', 'kilo'))).toMatchObject({ ok: true });
    await ben.up();
    await settle(ada, ben);
    await settle(ben, ada);
    const md = await same(opened, ada, ben);
    expect(md, 'Ben\'s words stay').toContain('BEN');
    expect.soft(md, 'Ben\'s words stay where he typed them').toContain('Alpha beta BEN gamma.');
    expect.soft(md, 'the push\'s change in that block is taken back').not.toContain('kilo');
    expect(md, 'the rest of the note is untouched').toContain('Second line.');
    expect.soft(editorText(ben.editor)).toContain('beta BEN');
    const next = await agentPush(opened, (pulled) => pulled);
    expect(next).toMatchObject({ ok: true });
    const hunks = failedHunks(next);
    expect(hunks.some((hunk) => /not placed/.test(hunk) && hunk.includes('kilo')), `the edit comes back as a failed hunk: ${JSON.stringify(hunks)}`).toBe(true);
    const third = await agentPush(opened, (pulled) => pulled);
    expect(failedHunks(third).filter((hunk) => /not placed/.test(hunk)), 'told once').toEqual([]);
  });

  it('keeps the person\'s words when the push removes the whole line they are typing in', async () => {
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

  it('a push that rewrote no one\'s words lands whole and its next push says nothing was not placed', async () => {
    const { opened, ada, ben } = await room(NOTE);
    typeAfter(ben.editor, 'Second', ' BEN');
    await ben.settle();
    expect(await agentPush(opened, (pulled) => pulled.replace('beta', 'kilo'))).toMatchObject({ ok: true });
    await ben.up();
    await settle(ada, ben);
    const md = await same(opened, ada, ben);
    expect(md).toContain('Alpha kilo gamma.');
    expect(md).toContain('Second BEN line.');
    expect(failedHunks(await agentPush(opened, (pulled) => pulled)).filter((hunk) => /not placed/.test(hunk))).toEqual([]);
  });

  it('what the push deleted keeps its text while a window has not confirmed the push', async () => {
    const { opened, ada, ben } = await room(NOTE);
    expect(await agentPush(opened, (pulled) => pulled.replace('beta', 'kilo'))).toMatchObject({ ok: true });
    await settle(ada, ben);
    expect(heldDeletedText(opened.dobj.document), 'the deleted word is still held').toContain('beta');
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

// Where a person's words sit against the agent's change: before it or after it, only spaces apart, across a bold or a
// link boundary, and at a line's start or end, the words stay and the change goes. A change elsewhere in the line goes
// through.
describe('a push and a person\'s words in the same line', () => {
  /** Types text at an offset of the first text node holding the needle (its start by default). */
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
    const md = await same(opened, ada, ben);
    const hunks = failedHunks(await agentPush(opened, (pulled) => pulled)).filter((hunk) => /not placed/.test(hunk));
    return { md, hunks };
  }

  const clashes = (label: string, note: string, type: (ben: LiveClient) => void, rewrite: [string, string]) =>
    it(label, async () => {
      const { md, hunks } = await race(note, type, rewrite);
      expect(md, 'Ben\'s words stay').toContain('BEN');
      expect(md, 'the push\'s change in that line is taken back').toContain(rewrite[0]);
      expect(md).not.toContain(rewrite[1]);
      expect(hunks.some((hunk) => hunk.includes(rewrite[1])), 'the agent is told: ' + JSON.stringify(hunks)).toBe(true);
    });

  clashes('a word typed before the rewritten one, a space apart', 'Alpha beta gamma.\n\nSecond line.\n',
    (ben) => typeAfter(ben.editor, 'Alpha', ' BEN'), ['beta', 'kilo']);
  clashes('a word typed after a bold word the push rewrote, across the bold boundary', 'Alpha **beta** gamma.\n\nSecond line.\n',
    (ben) => typeAt(ben, ' gamma.', ' BEN', 'start'), ['beta', 'kilo']);
  clashes('a word typed before a bold word the push rewrote, across the bold boundary', 'Alpha **beta** gamma.\n\nSecond line.\n',
    (ben) => typeAt(ben, 'Alpha ', 'BEN ', 'end'), ['beta', 'kilo']);
  clashes('a word typed after a link whose words the push rewrote, across the link boundary',
    'Alpha [beta](https://example.com/a) gamma.\n\nSecond line.\n', (ben) => typeAt(ben, ' gamma.', ' BEN', 'start'), ['beta', 'kilo']);
  clashes('a word typed at the start of a line whose first word the push rewrote', 'Beta gamma.\n\nSecond line.\n',
    (ben) => typeAt(ben, 'Beta gamma.', 'BEN ', 'start'), ['Beta', 'Kilo']);
  clashes('a word typed at the end of a line whose last word the push rewrote', 'Alpha gamma.\n\nSecond line.\n',
    (ben) => typeAt(ben, 'Alpha gamma.', ' BEN', 'end'), ['gamma.', 'delta.']);

  it('an agent change elsewhere in the same line goes through', async () => {
    const { md, hunks } = await race('Alpha beta gamma delta epsilon.\n\nSecond line.\n', (ben) => typeAfter(ben.editor, 'Alpha', ' BEN'), ['epsilon', 'kilo']);
    expect(md).toContain('Alpha BEN beta gamma delta kilo.');
    expect(hunks).toEqual([]);
  });
});
