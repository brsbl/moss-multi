// Deletion events (A§14): one event per act of removing words, with who removed them, whose words they were and the
// removed markdown itself; none for fixing your own typing, for an undo inside the act, or for turning a block into
// another kind; an agent's push is one event however many passages it removes. A version is saved just before words
// someone else wrote are removed. History's dot: someone else changed the note since you last saw it, never you.
import { $createParagraphNode, $createTextNode, $getRoot, $getSelection, $isRangeSelection, type ElementNode, type LexicalNode, type TextNode } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { sha256Hex } from '../../src/doc/bases.ts';
import { REMOVAL_SETTLE_MS, type RemovalMeta } from '../../src/doc/removals.ts';
import { DocDO } from '../../src/doc-do.ts';
import { openDoc, start, type Opened } from './do-harness.ts';
import { LiveClient, syncAll } from './live-client.ts';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const ADA = { id: 'ada', role: 'editor' as const, name: 'Ada' };
const BEN = { id: 'ben', role: 'editor' as const, name: 'Ben' };
const AGENT = { id: 'agent-1', name: 'Scribe' };

function update(client: LiveClient, fn: () => void): void {
  client.editor.update(fn, { discrete: true });
  if (client.errors.length) throw client.errors[0];
}

/** A note Ada writes two lines into, live, with Ben on it. */
async function shared(): Promise<{ opened: Opened; ada: LiveClient; ben: LiveClient }> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada' });
  const ada = await LiveClient.open(opened, ADA);
  const ben = await LiveClient.open(opened, BEN);
  onTestFinished(() => {
    ada.dispose();
    ben.dispose();
  });
  update(ada, () => {
    const root = $getRoot();
    (root.getFirstChild() as ElementNode).append($createTextNode('First line by Ada.'));
    const second = $createParagraphNode();
    second.append($createTextNode('Second line Ada typed.'));
    root.append(second);
  });
  await syncAll(ada, ben);
  await syncAll(ada, ben);
  return { opened, ada, ben };
}

async function removals(opened: Opened): Promise<RemovalMeta[]> {
  const result = await opened.dobj.listRemovals({ reviewer: ADA });
  if (!result.ok) throw new Error('list refused: ' + result.reason);
  return result.removals;
}

/** Lets every open run settle. */
async function settled(...clients: LiveClient[]): Promise<void> {
  await vi.advanceTimersByTimeAsync(REMOVAL_SETTLE_MS + 1);
  await syncAll(...clients);
}

const $last = () => $getRoot().getLastChild() as ElementNode;
const $text = (block: ElementNode) => block.getFirstChild() as TextNode;

describe('deletion events @p:mean-3', () => {
  it('records a line someone else removed as one event: who, whose words, and the markdown', async () => {
    const { opened, ada, ben } = await shared();
    update(ben, () => $last().remove());
    await syncAll(ben, ada);
    await settled(ada, ben);
    const [event, ...rest] = await removals(opened);
    expect(rest).toEqual([]);
    expect(event).toMatchObject({ by: 'ben', byName: 'Ben', byKind: 'user', authorIds: ['ada'], hasBefore: true });
    expect(event!.passages.map((p) => [p.markdown, p.whole])).toEqual([['Second line Ada typed.', true]]);
    const full = await opened.dobj.getRemoval({ id: event!.id, reviewer: ADA });
    expect(full.ok && full.removal.before).toContain('Second line Ada typed.');
  });

  it('saves a version just before words someone else wrote are removed, so a line typed between saves is kept', async () => {
    const { opened, ada, ben } = await shared();
    const before = await opened.dobj.listVersions({ reviewer: ADA });
    expect(before.ok && before.versions).toEqual([]);
    update(ben, () => $last().remove());
    await syncAll(ben, ada);
    const listed = await opened.dobj.listVersions({ reviewer: ADA });
    if (!listed.ok) throw new Error('refused');
    expect(listed.versions.map((v) => v.kind)).toEqual(['auto']);
    const saved = await opened.dobj.getVersion({ id: listed.versions[0]!.id, reviewer: ADA });
    expect(saved.ok && saved.version.markdown).toContain('Second line Ada typed.');
  });

  it('makes no event when Enter splits someone else\'s line: the words moved, none went', async () => {
    const { opened, ada, ben } = await shared();
    update(ben, () => {
      $text($last()).select(7, 7);
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.insertParagraph();
    });
    await syncAll(ben, ada);
    await settled(ada, ben);
    expect(await removals(opened)).toEqual([]);
  });

  it('makes one event of a run of deletions in one place, with only the letters that went', async () => {
    const { opened, ada, ben } = await shared();
    const trail: string[] = [];
    const errors = vi.spyOn(console, 'error');
    // Ben has written in the note before, as anyone deleting in a browser has bound it first: a harness client's
    // first frame after binding can carry its binding's own sync with the edit.
    update(ben, () => {
      const line = $createParagraphNode();
      line.append($createTextNode('Ben was here.'));
      $getRoot().getFirstChild()!.insertBefore(line);
    });
    await syncAll(ben, ada);
    await vi.advanceTimersByTimeAsync(REMOVAL_SETTLE_MS + 1_000);
    for (let i = 0; i < 3; i += 1) {
      update(ben, () => {
        // As Backspace does it, from just before the full stop: "typed." becomes "ty.".
        const text = $text($last());
        text.spliceText(text.getTextContent().length - 2, 1, '');
      });
      await syncAll(ben, ada);
      const listed = await opened.dobj.listVersions({ reviewer: ADA });
      trail.push(i + ': versions ' + (listed.ok ? listed.versions.length : 'refused') + ', ben ' + JSON.stringify(ben.editor.getEditorState().read(() => $getRoot().getTextContent())));
      await vi.advanceTimersByTimeAsync(500);
    }
    trail.push('errors ' + JSON.stringify(errors.mock.calls.map((call) => String(call[0]).slice(0, 120))));
    await settled(ada, ben);
    const events = await removals(opened);
    expect(events).toHaveLength(1);
    const full = await opened.dobj.getRemoval({ id: events[0]!.id, reviewer: ADA });
    const shown = trail.join(' | ') + ' || ' + (full.ok ? JSON.stringify(full.removal, (key, value) => (key === 'comments' || key === 'anchors' ? undefined : value)).slice(0, 900) : 'refused');
    expect(events[0]!.passages.map((p) => [p.markdown, p.whole]), shown).toEqual([['ped', false]]);
  });

  it('makes no event when you fix your own typing as you go', async () => {
    const { opened, ada, ben } = await shared();
    update(ada, () => $text($last()).setTextContent('Second line Ada typ'));
    await syncAll(ada, ben);
    await settled(ada, ben);
    expect(await removals(opened)).toEqual([]);
  });

  it('makes no event when the words come back within the act, as an undo puts them back', async () => {
    const { opened, ada, ben } = await shared();
    update(ben, () => $last().remove());
    await syncAll(ben, ada);
    update(ben, () => {
      const again = $createParagraphNode();
      again.append($createTextNode('Second line Ada typed.'));
      $getRoot().append(again);
    });
    await syncAll(ben, ada);
    await settled(ada, ben);
    expect(await removals(opened)).toEqual([]);
  });

  it('makes no event when a block is turned into another kind of block', async () => {
    const { opened, ada, ben } = await shared();
    update(ben, () => {
      const Heading = ben.editor._nodes.get('heading')!.klass as unknown as new (tag: string) => ElementNode;
      const block = $last();
      const heading = new Heading('h2');
      block.replace(heading as unknown as LexicalNode as ElementNode, true);
    });
    await syncAll(ben, ada);
    await settled(ada, ben);
    expect(await removals(opened)).toEqual([]);
  });

  it('tells the person typing in the removed line who removed it, and no one else, once per act', async () => {
    const { ada, ben } = await shared();
    update(ben, () => $last().remove());
    await syncAll(ben, ada);
    await settled(ada, ben);
    const heard = (client: LiveClient) => client.socket.events.filter((event) => event.t === 'removal' || event.t === 'removal-settled');
    expect(heard(ada)).toEqual([
      expect.objectContaining({ t: 'removal', by: 'ben', name: 'Ben', kind: 'user', typing: ['ada'], whole: true, lines: 1 }),
      expect.objectContaining({ t: 'removal-settled', kept: true }),
    ]);
    // Every socket hears it; only the people named in typing are told.
    expect(heard(ben).filter((event) => event.t === 'removal').every((event) => event.t === 'removal' && !event.typing.includes('ben'))).toBe(true);
  });

  it('records an agent push that removes two passages as one event, named for the agent', async () => {
    const opened = await start(openDoc());
    const body = 'Alpha line stays.\n\nBravo line goes.\n\nCharlie stays.\n\nDelta goes too.\n';
    await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada', markdown: body });
    const pushed = await opened.dobj.push({
      newText: 'Alpha line stays.\n\nCharlie stays.\n', baseHash: await sha256Hex(body), baseText: body, reviewer: { id: AGENT.id, role: 'editor' },
      actor: { kind: 'agent', principalId: AGENT.id, sessionId: null, shareToken: null }, presence: AGENT, authorName: AGENT.name,
    });
    expect(pushed.ok).toBe(true);
    const events = await removals(opened);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ by: AGENT.id, byName: 'Scribe', byKind: 'agent' });
    expect(events[0]!.passages.map((p) => p.markdown)).toEqual(['Bravo line goes.', 'Delta goes too.']);
  });

  it('keeps events within the note bound, the newest always', async () => {
    const original = DocDO.removalBounds;
    DocDO.removalBounds = { kept: 2, bytes: original.bytes };
    onTestFinished(() => {
      DocDO.removalBounds = original;
    });
    const { opened, ada, ben } = await shared();
    for (const word of ['one', 'two', 'three']) {
      update(ada, () => {
        const line = $createParagraphNode();
        line.append($createTextNode('Line ' + word + ' by Ada.'));
        $getRoot().append(line);
      });
      await syncAll(ada, ben);
      update(ben, () => $last().remove());
      await syncAll(ben, ada);
      await settled(ada, ben);
    }
    expect((await removals(opened)).map((event) => event.passages[0]?.markdown)).toEqual(['Line three by Ada.', 'Line two by Ada.']);
  });
});

describe("History's dot @p:mean-3", () => {
  it('shows when someone else changed the note since you last saw it, never for your own edits', async () => {
    const { opened, ada, ben } = await shared();
    const dot = async (reviewer: typeof ADA | typeof BEN, seen = false) => {
      const result = await opened.dobj.historySeen({ seen, reviewer });
      if (!result.ok) throw new Error('refused');
      return result.unseen;
    };
    // Both were here while it changed.
    await ada.socket.drop();
    expect(await dot(ADA)).toBe(false);
    vi.advanceTimersByTime(10_000);
    update(ben, () => $text($last()).setTextContent('Second line Ada typed, and Ben added this.'));
    await syncAll(ben);
    expect(await dot(ADA), 'Ben changed it after Ada left').toBe(true);
    expect(await dot(BEN), 'his own edits never raise it').toBe(false);
    expect(await dot(ADA, true), 'opening History is seeing it').toBe(false);
    expect(await dot(ADA)).toBe(false);
  });
});
