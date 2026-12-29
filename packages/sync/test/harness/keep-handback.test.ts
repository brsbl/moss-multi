// T9.57 (docs/ARCHITECTURE.md §10.12, doc/handback.ts): a tab on the bundle from before the keep rule merges by
// published Yjs, so it may not write. The Worker forwards its socket with the trusted handback header; the DocDO
// sends it sync step 1, takes its step 2 without applying it, keeps the text the note lacks for that person, and
// closes it 4426. The person's next window on the note is sent {t:'handback', blocks}.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as decoding from 'lib0/decoding';
import * as Y from 'yjs';
import { CLOSE } from '@moss-multi/protocol/sync';
import { bindLexical, openDoc, start, type Opened } from './do-harness.ts';
import { ADA, BEN, connectWindow, rowCount, typeAfter } from './keep-harness.ts';
import { LiveClient } from './live-client.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const LINES = 'One.\n\nTwo is here.\n\nThree.\n';

async function note(): Promise<Opened> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada', markdown: LINES });
  return opened;
}

/** An outdated tab of Ben's: it holds the note as it last synced, plus words the server never took. */
function outdatedTab(opened: Opened, words: string): Y.Doc {
  const doc = new Y.Doc();
  const tab = bindLexical(doc);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(opened.dobj.document));
  tab.flush();
  typeAfter(tab.editor, 'Two is here.', words);
  tab.flush();
  onTestFinished(() => doc.destroy());
  return doc;
}

const handbacks = (client: LiveClient) => client.socket.events.filter((event) => event.t === 'handback');

describe('an outdated tab', () => {
  it('is sent step 1, its step 2 is not applied, the text the note lacks is kept, and it is closed 4426', async () => {
    const opened = await note();
    const doc = outdatedTab(opened, ' TAB WORDS');
    const before = Y.encodeStateVector(opened.dobj.document);
    const tab = await connectWindow(opened, BEN, { handback: true }, doc);
    const first = tab.socket.sent[0];
    expect(first, 'the server asks first').toBeInstanceOf(Uint8Array);
    const decoder = decoding.createDecoder(first as Uint8Array);
    expect([decoding.readVarUint(decoder), decoding.readVarUint(decoder)], 'a sync step 1').toEqual([0, 0]);
    expect(tab.closed).toBeNull();
    await tab.pump();
    expect(tab.closed?.code).toBe(CLOSE.outdated);
    expect(Y.encodeStateVector(opened.dobj.document), 'its answer is not applied').toEqual(before);
    expect(await opened.dobj.exportMarkdown()).not.toContain('TAB WORDS');
    const held = opened.backing.query<{ principal: string; blocks: string }>('SELECT principal, blocks FROM keep_handback');
    expect(held.map((row) => row.principal)).toEqual(['ben']);
    expect(JSON.parse(held[0]!.blocks) as string[]).toContainEqual(expect.stringContaining('TAB WORDS'));

    // Ben's next window is offered the text, once; Ada's is not.
    const ada = await LiveClient.open(opened, ADA);
    const next = await LiveClient.open(opened, BEN);
    const again = await LiveClient.open(opened, BEN);
    onTestFinished(() => {
      for (const client of [ada, next, again]) client.dispose();
    });
    expect(handbacks(ada), 'not someone else\'s text').toEqual([]);
    expect(handbacks(next)).toEqual([{ t: 'handback', blocks: [expect.stringContaining('TAB WORDS')], at: expect.any(Number) }]);
    expect(handbacks(again), 'offered once').toEqual([]);
    expect(rowCount(opened.backing, 'keep_handback')).toBe(0);
  });

  it('that never answers is closed 4426 after ten seconds, and nothing is kept', async () => {
    const opened = await note();
    const tab = await connectWindow(opened, BEN, { handback: true }, outdatedTab(opened, ' TAB WORDS'));
    vi.advanceTimersByTime(9_000);
    expect(tab.closed).toBeNull();
    vi.advanceTimersByTime(1_000);
    expect(tab.closed?.code).toBe(CLOSE.outdated);
    expect(rowCount(opened.backing, 'keep_handback')).toBe(0);
  });

  it('of a viewer is closed 4426 at once and asked nothing', async () => {
    const opened = await note();
    const tab = await connectWindow(opened, { id: 'vic', name: 'Vic', role: 'viewer' }, { handback: true }, outdatedTab(opened, ' TAB WORDS'));
    expect(tab.closed?.code).toBe(CLOSE.outdated);
    expect(tab.socket.sent).toEqual([]);
  });
});
