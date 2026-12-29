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
import { agentPush, editorText, refusals, room, settle, suggestAndAccept, typeAfter, without } from './keep-harness.ts';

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
