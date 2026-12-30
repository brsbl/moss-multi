// Deletion events (A§14): one event per act of removing words, with who removed them, whose words they were and the
// removed markdown itself; none for fixing your own typing, for an undo inside the act, or for turning a block into
// another kind; an agent's push is one event however many passages it removes. A version is saved just before words
// someone else wrote are removed. History's dot: someone else changed the note since you last saw it, never you.
import { $createParagraphNode, $createTextNode, $getRoot, $getSelection, $isRangeSelection, type ElementNode, type LexicalNode, type TextNode } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';
import { $importNoteBody } from '../../src/converter/index.ts';
import { sha256Hex } from '../../src/doc/bases.ts';
import { alreadyBack, ANNOUNCE_MS, isBack, occurrences, REMOVAL_SETTLE_MS, RESTORE_CLAIM_MS, type RemovalMeta } from '../../src/doc/removals.ts';
import { DocDO } from '../../src/doc-do.ts';
import { openDoc, start, wake, type Opened } from './do-harness.ts';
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
const CAROL = { id: 'carol', role: 'editor' as const, name: 'Carol' };
const AGENT = { id: 'agent-1', name: 'Scribe' };

/** A pane's presence frame for client, as Ada: a socket with a caret. */
function presence(client: number): Uint8Array {
  const value = { name: 'Ada', color: '#abcdef', user: { principalId: 'ada', name: 'Ada', isAgent: false, color: '#abcdef', colorSettled: true } };
  const body = encoding.createEncoder();
  encoding.writeVarUint(body, 1); encoding.writeVarUint(body, client); encoding.writeVarUint(body, 1);
  encoding.writeVarString(body, JSON.stringify(value));
  const out = encoding.createEncoder(); encoding.writeVarUint(out, 1);
  encoding.writeVarUint8Array(out, encoding.toUint8Array(body));
  return encoding.toUint8Array(out);
}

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
    // Only the person typing is told: the remover hears nothing.
    expect(heard(ben)).toEqual([]);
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

describe('deletion messages and restores @p:mean-3', () => {
  const told = (client: LiveClient) => client.socket.events.filter((event) => event.t === 'removal');

  it('tells only the person typing there, on their own sockets: never the remover, another editor or a link visitor', async () => {
    const { opened, ada, ben } = await shared();
    const carol = await LiveClient.open(opened, { id: 'carol', role: 'editor', name: 'Carol' });
    const link = await LiveClient.open(opened, { id: 'link', kind: 'anonymous', name: 'Anonymous', share: 'token', role: 'editor' });
    onTestFinished(() => {
      carol.dispose();
      link.dispose();
    });
    await syncAll(ada, ben, carol, link);
    // The link visitor types in Ada's line too: they are typing there, but a link alone never learns who deleted it.
    update(link, () => $text($last()).setTextContent('Second line Ada typed. A visitor adds this.'));
    await syncAll(link, ada, ben, carol);
    update(ben, () => $last().remove());
    await syncAll(ben, ada, carol, link);
    await settled(ada, ben, carol, link);
    expect(told(ada)).toEqual([expect.objectContaining({ by: 'ben', name: 'Ben', typing: ['ada'] })]);
    for (const other of [ben, carol, link]) expect(other.socket.events.filter((event) => event.t === 'removal' || event.t === 'removal-settled')).toEqual([]);
  });

  it('tells no one when the words are not really gone: bold, Enter, the same words moved', async () => {
    const { opened, ada, ben } = await shared();
    update(ben, () => {
      $text($last()).select(0, 6);
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.formatText('bold');
    });
    await syncAll(ben, ada);
    await vi.advanceTimersByTimeAsync(ANNOUNCE_MS + 1);
    update(ben, () => {
      const last = $last().getLastChild() as TextNode;
      last.select(3, 3);
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.insertParagraph();
    });
    await syncAll(ben, ada);
    await settled(ada, ben);
    expect(told(ada)).toEqual([]);
    expect(await removals(opened)).toEqual([]);
  });

  it('still tells the person typing after the note is evicted between their typing and the deletion', async () => {
    const { opened, ada, ben } = await shared();
    update(ada, () => $text($last()).setTextContent('Second line Ada typed, and more.'));
    await syncAll(ada, ben);
    await vi.advanceTimersByTimeAsync(10_000);
    const woken = await start(wake(opened));
    await ada.resync(woken);
    await ben.resync(woken);
    await vi.advanceTimersByTimeAsync(10_000);
    const mark = told(ada).length;
    update(ben, () => $last().remove());
    await syncAll(ben, ada);
    await settled(ada, ben);
    expect(told(ada).slice(mark)).toEqual([expect.objectContaining({ by: 'ben', typing: ['ada'] })]);
  });

  it('makes one event each when two people delete at once', async () => {
    const { opened, ada, ben } = await shared();
    update(ben, () => {
      const line = $createParagraphNode();
      line.append($createTextNode('A line Ben wrote.'));
      $getRoot().append(line);
    });
    await syncAll(ben, ada);
    update(ada, () => $last().remove());
    update(ben, () => ($getRoot().getChildren().find((block) => block.getTextContent() === 'Second line Ada typed.') as ElementNode).remove());
    await syncAll(ada, ben);
    await settled(ada, ben);
    const events = await removals(opened);
    expect(events.map((event) => [event.by, event.passages.map((p) => p.markdown)]).sort()).toEqual([
      ['ada', ['A line Ben wrote.']],
      ['ben', ['Second line Ada typed.']],
    ]);
  });

  it('restores a passage once: two people at once, or a double click, get already-restored', async () => {
    const { opened, ada, ben } = await shared();
    update(ben, () => $last().remove());
    await syncAll(ben, ada);
    await settled(ada, ben);
    const [event] = await removals(opened);
    const claim = (reviewer: typeof ADA | typeof BEN) => opened.dobj.removalRestored({ id: event!.id, passage: 0, byName: reviewer.name, reviewer });
    const both = await Promise.all([claim(ADA), claim(BEN)]);
    expect(both.filter((result) => result.ok)).toHaveLength(1);
    expect(both.find((result) => !result.ok)).toMatchObject({ ok: false, status: 409, reason: 'already-restored' });
    expect(await claim(ADA), 'a second click').toMatchObject({ ok: false, status: 409, reason: 'already-restored' });
  });

  it('offers Restore again once a restore was undone, and refuses words already back in the note', async () => {
    const { opened, ada, ben } = await shared();
    update(ben, () => $last().remove());
    await syncAll(ben, ada);
    await settled(ada, ben);
    const [event] = await removals(opened);
    const claim = () => opened.dobj.removalRestored({ id: event!.id, passage: 0, byName: 'Ada', reviewer: ADA });
    expect((await claim()).ok).toBe(true);
    // Its words never came, nor word of what it put in: past the claim it stands no more.
    await vi.advanceTimersByTimeAsync(RESTORE_CLAIM_MS + 1);
    expect((await removals(opened))[0]!.restored).toEqual([]);
    expect((await claim()).ok).toBe(true);
    // Ben undoes his own deletion: the words are back, so restoring them again is refused.
    update(ben, () => {
      const again = $createParagraphNode();
      again.append($createTextNode('Second line Ada typed.'));
      $getRoot().append(again);
    });
    await syncAll(ben, ada);
    await vi.advanceTimersByTimeAsync(RESTORE_CLAIM_MS + 1);
    expect(await claim()).toMatchObject({ ok: false, status: 409, reason: 'already-restored' });
  });

  it('tracks a restore by what it put in: edits around it keep it, an undo frees it', async () => {
    const { opened, ada, ben } = await shared();
    update(ben, () => $last().remove());
    await syncAll(ben, ada);
    await settled(ada, ben);
    const [event] = await removals(opened);
    const claim = (reviewer: typeof ADA | typeof BEN) => opened.dobj.removalRestored({ id: event!.id, passage: 0, byName: reviewer.name, reviewer });
    expect((await claim(ADA)).ok).toBe(true);
    const from = Y.getState(ada.doc.store, ada.doc.clientID);
    update(ada, () => {
      const back = $createParagraphNode();
      back.append($createTextNode('Second line Ada typed.'));
      $getRoot().append(back);
    });
    const to = Y.getState(ada.doc.store, ada.doc.clientID);
    await syncAll(ada, ben);
    const items = { client: ada.doc.clientID, from, to };
    expect((await opened.dobj.removalRestored({ id: event!.id, passage: 0, byName: 'Ada', reviewer: ADA, items })).ok).toBe(true);
    // Its words edited, so they no longer read as the passage, and long past the claim: it still stands.
    update(ada, () => $text($last()).setTextContent('Second line, now edited.'));
    update(ada, () => $getRoot().getFirstChildOrThrow<ElementNode>().append($createTextNode(' More.')));
    await syncAll(ada, ben);
    await vi.advanceTimersByTimeAsync(RESTORE_CLAIM_MS + 1);
    expect(await claim(BEN)).toMatchObject({ ok: false, status: 409, reason: 'already-restored' });
    const restoredOf = async () => (await removals(opened)).find((e) => e.id === event!.id)!.restored;
    expect((await restoredOf()).map((entry) => entry.by)).toEqual(['ada']);
    // Undone: what it put in is gone, so it can be restored again.
    update(ada, () => $last().remove());
    await syncAll(ada, ben);
    expect(await restoredOf()).toEqual([]);
    expect((await claim(BEN)).ok).toBe(true);
  });

  it('does not take a long passage that also sits elsewhere in the note as restored', async () => {
    const { opened, ada, ben } = await shared();
    const long = 'This sentence is long enough to pass forty characters easily.';
    update(ada, () => {
      const copy = $createParagraphNode();
      copy.append($createTextNode('Quoted: ' + long + ' (copy)'));
      $getRoot().getFirstChildOrThrow().insertBefore(copy);
      const line = $createParagraphNode();
      line.append($createTextNode(long));
      $getRoot().append(line);
    });
    await syncAll(ada, ben);
    await syncAll(ada, ben);
    update(ben, () => $last().remove());
    await syncAll(ben, ada);
    await settled(ada, ben);
    const [event] = await removals(opened);
    expect(event!.passages[0]!.markdown).toBe(long);
    expect((await opened.dobj.removalRestored({ id: event!.id, passage: 0, byName: 'Ada', reviewer: ADA })).ok).toBe(true);
  });

  for (const [kind, first, second, words] of [
    ['list items', 'item two', 'item three', ['- item two', '- item three']],
    ['table rows', 'Apples', 'Pears', ['| Apples | 3 |', '| Pears | 5 |']],
  ] as const) {
    it('makes one event each when two people delete neighbouring ' + kind + ' at once', async () => {
      const { opened, ada, ben } = await shared();
      const carol = await LiveClient.open(opened, CAROL);
      onTestFinished(() => carol.dispose());
      update(ada, () => $importNoteBody(['Intro.', '', '- item one', '- item two', '- item three', '', '| Fruit | Qty |', '| --- | --- |', '| Apples | 3 |', '| Pears | 5 |', '', 'End.'].join('\n')));
      await syncAll(ada, ben, carol);
      await syncAll(ada, ben, carol);
      const $cut = (text: string) => {
        let node: LexicalNode | null = $getRoot().getAllTextNodes().find((t) => t.getTextContent() === text) ?? null;
        while (node && node.getType() !== 'listitem' && node.getType() !== 'tablerow') node = node.getParent();
        node!.remove();
      };
      update(ben, () => $cut(first));
      update(carol, () => $cut(second));
      await syncAll(ben, carol, ada);
      await syncAll(ben, carol, ada);
      await settled(ada, ben, carol);
      const events = await removals(opened);
      expect(events.map((event) => [event.by, event.passages.map((p) => p.markdown.replace(/\s+/g, ' '))]).sort()).toEqual([
        ['ben', [words[0]]],
        ['carol', [words[1]]],
      ]);
    });
  }

  it('saves the version before a deletion at the auto versions\' pace, not once per run', async () => {
    const { opened, ada, ben } = await shared();
    update(ada, () => {
      for (const word of ['three', 'four']) {
        const line = $createParagraphNode();
        line.append($createTextNode('Line ' + word + ' by Ada.'));
        $getRoot().append(line);
      }
    });
    await syncAll(ada, ben);
    for (let i = 0; i < 3; i += 1) {
      // Ada keeps writing between Ben's deletions, so each run has something new to save.
      update(ada, () => {
        const line = $createParagraphNode();
        line.append($createTextNode('More from Ada, ' + i + '.'));
        $getRoot().append(line);
      });
      await syncAll(ada, ben);
      update(ben, () => $last().remove());
      await syncAll(ben, ada);
      await settled(ada, ben);
    }
    const listed = await opened.dobj.listVersions({ reviewer: ADA });
    expect(listed.ok && listed.versions.filter((v) => v.kind === 'auto')).toHaveLength(1);
  });

  // Code blocks keep their code in a payload, so they go in as the editor makes them: each right after the first line.
  const BLOCKS = [
    'Text above the code.', '', 'Text above the picture.', '', '![First picture](assets/one.png)', '', '![Lone picture](assets/two.png)', '',
    '![Captioned](assets/five.png) A caption beside it', '', '![Pair one](assets/three.png)', '', '![Pair two](assets/four.png)', '', 'End.',
  ].join('\n');
  /** The top-level blocks from the one whose text or picture is first (or the nth code block, 'code#n'), count of them. */
  const $tops = (first: string, count: number) => {
    const children = $getRoot().getChildren();
    const code = first.startsWith('code#') ? Number(first.slice(5)) : -1;
    const codes = children.filter((node) => node.getType() === 'code-block');
    const at = code >= 0 ? children.indexOf(codes[code]!) : children.findIndex((node) => node.getTextContent().includes(first) || JSON.stringify(node.exportJSON()).includes(first));
    if (at === -1) throw new Error('no block holds ' + first);
    return children.slice(at, at + count);
  };
  async function blocks(): Promise<{ opened: Opened; ada: LiveClient; ben: LiveClient }> {
    const { opened, ada, ben } = await shared();
    update(ada, () => $importNoteBody(BLOCKS));
    for (const code of ['y = 3', 'x = 2', 'const a = 1;']) ada.insert('code-block', code);
    await syncAll(ada, ben);
    await syncAll(ada, ben);
    return { opened, ada, ben };
  }
  for (const [kind, first, count, want] of [
    ['a paragraph with the picture below it', 'Text above the picture.', 2, ['Text above the picture.\n\n![First picture](assets/one.png)']],
    ['a paragraph with the code block below it', 'Text above the code.', 2, ['Text above the code.\n\n~~~plaintext\nconst a = 1;\n~~~']],
    ['a picture alone', 'assets/two.png', 1, ['![Lone picture](assets/two.png)']],
    ['a picture with its caption', 'assets/five.png', 1, ['![Captioned](assets/five.png) A caption beside it']],
    ['two pictures in a row', 'assets/three.png', 2, ['![Pair one](assets/three.png)\n\n![Pair two](assets/four.png)']],
  ] as const) {
    it('keeps ' + kind + ' whole in the event, picture and code included', async () => {
      const { opened, ada, ben } = await blocks();
      update(ben, () => {
        for (const node of $tops(first, count)) node.remove();
      });
      await syncAll(ben, ada);
      await settled(ada, ben);
      const events = await removals(opened);
      expect(events.map((event) => event.passages.map((p) => p.markdown.split('\n').map((line) => line.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').replace(/```/g, '~~~')))).toEqual([want]);
    });
  }
  for (const [kind, first, second, words] of [
    ['pictures', 'assets/three.png', 'assets/four.png', ['![Pair one](assets/three.png)', '![Pair two](assets/four.png)']],
    ['code blocks', 'code#1', 'code#2', ['~~~plaintext\nx = 2\n~~~', '~~~plaintext\ny = 3\n~~~']],
  ] as const) {
    it('makes one event each when two people delete neighbouring ' + kind + ' at once', async () => {
      const { opened, ada, ben } = await blocks();
      const carol = await LiveClient.open(opened, CAROL);
      onTestFinished(() => carol.dispose());
      await syncAll(ada, ben, carol);
      update(ben, () => $tops(first, 1)[0]!.remove());
      update(carol, () => $tops(second, 1)[0]!.remove());
      await syncAll(ben, carol, ada);
      await syncAll(ben, carol, ada);
      await settled(ada, ben, carol);
      const events = await removals(opened);
      expect(events.map((event) => [event.by, event.passages.map((p) => p.markdown.replace(/```/g, '~~~'))]).sort()).toEqual([
        ['ben', [words[0]]],
        ['carol', [words[1]]],
      ]);
    });
  }

  /** Ada's lines, one paragraph each, after the two the note starts with. */
  function $lines(...texts: string[]) {
    for (const text of texts) {
      const line = $createParagraphNode();
      line.append($createTextNode(text));
      $getRoot().append(line);
    }
  }
  /** The note's markdown from the line holding first to the end of the line holding last. */
  const sliceOf = (markdown: string, first: string, last: string) => {
    const from = markdown.lastIndexOf('\n', markdown.indexOf(first)) + 1;
    const end = markdown.indexOf('\n', markdown.indexOf(last));
    return markdown.slice(from, end === -1 ? markdown.length : end);
  };

  it('keeps lines that only look like a formula, a table, a quote, a heading, a list, code or a picture', async () => {
    const { opened, ada, ben } = await shared();
    const looks = ['Intro to lunch.', '$20 for lunch', '| only words here', '> only words here', '# only words here', '- only words here', '~~~ only words here', '![only words here', '<only words here', 'We met at noon.'];
    update(ada, () => $lines(...looks));
    await syncAll(ada, ben);
    await syncAll(ada, ben);
    const before = await opened.dobj.exportMarkdown();
    update(ben, () => {
      for (const node of $getRoot().getChildren().filter((n) => looks.includes(n.getTextContent()))) node.remove();
    });
    await syncAll(ben, ada);
    await settled(ada, ben);
    const events = await removals(opened);
    expect(events.map((event) => event.passages.map((p) => p.markdown))).toEqual([[sliceOf(before, 'Intro to lunch.', 'We met at noon.')]]);
  });

  it('keeps a picture inside a list item in a deletion of several blocks', async () => {
    const { opened, ada, ben } = await shared();
    update(ada, () => $importNoteBody(['Above the list.', '', '- ![Listed](assets/six.png)', '- second item', '', 'End.'].join('\n')));
    await syncAll(ada, ben);
    await syncAll(ada, ben);
    const before = await opened.dobj.exportMarkdown();
    expect(before, 'declared setup: the picture is in the list').toContain('six.png');
    update(ben, () => {
      const children = $getRoot().getChildren();
      const at = children.findIndex((n) => n.getTextContent() === 'Above the list.');
      for (const node of children.slice(at, at + 2)) node.remove();
    });
    await syncAll(ben, ada);
    await settled(ada, ben);
    const events = await removals(opened);
    expect(events.map((event) => event.passages.map((p) => p.markdown))).toEqual([[sliceOf(before, 'Above the list.', 'second item')]]);
  });

  it('never credits a code block someone else deleted beside you to an embed in your own paragraph', async () => {
    const { opened, ada, ben } = await blocks();
    const carol = await LiveClient.open(opened, CAROL);
    onTestFinished(() => carol.dispose());
    ada.insert('formula', '1+1');
    await syncAll(ada, ben, carol);
    await syncAll(ada, ben, carol);
    update(ben, () => $tops('Formula: ', 1)[0]!.remove());
    update(carol, () => $tops('code#0', 1)[0]!.remove());
    await syncAll(ben, carol, ada);
    await syncAll(ben, carol, ada);
    await settled(ada, ben, carol);
    const events = await removals(opened);
    const of = (who: string) => events.filter((event) => event.by === who).flatMap((event) => event.passages.map((p) => p.markdown.replace(/```/g, '~~~')));
    expect(of('carol')).toEqual(['~~~plaintext\nconst a = 1;\n~~~']);
    expect(of('ben').join('\n'), 'his own formula line, not her code').not.toContain('const a');
  });

  it('restores each of two identical neighbouring lines two people deleted: the second is not taken as back', async () => {
    const { opened, ada, ben } = await shared();
    const carol = await LiveClient.open(opened, CAROL);
    onTestFinished(() => carol.dispose());
    update(ada, () => $lines('Same words here.', 'Same words here.', 'End.'));
    await syncAll(ada, ben, carol);
    await syncAll(ada, ben, carol);
    const same = () => $getRoot().getChildren().filter((n) => n.getTextContent() === 'Same words here.');
    update(ben, () => same()[0]!.remove());
    update(carol, () => same()[1]!.remove());
    await syncAll(ben, carol, ada);
    await syncAll(ben, carol, ada);
    await settled(ada, ben, carol);
    const events = await removals(opened);
    expect(events.map((event) => event.by).sort()).toEqual(['ben', 'carol']);
    const claim = (event: RemovalMeta) => opened.dobj.removalRestored({ id: event.id, passage: 0, byName: 'Ada', reviewer: ADA });
    expect((await claim(events[0]!)).ok).toBe(true);
    // The first one's words go back.
    update(ada, () => {
      const back = $createParagraphNode();
      back.append($createTextNode('Same words here.'));
      $getRoot().getChildren().find((n) => n.getTextContent() === 'End.')!.insertBefore(back);
    });
    await syncAll(ada, ben, carol);
    expect((await claim(events[1]!)).ok, 'only one of the two is back').toBe(true);
    expect(await claim(events[1]!), 'a second click').toMatchObject({ ok: false, status: 409, reason: 'already-restored' });
  });

  // Every case the reviews raised. A case the copies cannot tell apart restores.
  const RESTORE = false;
  const BACK = true;
  it.each([
    ['nothing of it is back', { back: false, now: 0, before: 1 }, RESTORE],
    ['the same words typed elsewhere, not where they were', { back: false, now: 1, before: 1 }, RESTORE],
    ['Ben undid his deletion', { back: true, now: 1, before: 1 }, BACK],
    ['Ben undid it and someone typed another copy', { back: true, now: 2, before: 1 }, BACK],
    ['a table row Ben undid after its padding changed', { back: true, now: 1, before: 1 }, BACK],
    ['Ben deleted one of two identical neighbouring lines', { back: true, now: 1, before: 2 }, RESTORE],
    ['Ben deleted one of two identical neighbouring lines and undid it', { back: true, now: 2, before: 2 }, BACK],
    ['Ben then Carol each deleted one, Ben undid: Carol\'s', { back: true, now: 1, before: 1, elsewhere: 1 }, RESTORE],
    ['Ben then Carol each deleted one, Ben undid: Ben\'s, which cannot be told from Carol undoing', { back: true, now: 1, before: 2, elsewhere: 1, takenLater: 1 }, RESTORE],
    ['Carol then Ben each deleted one, Ben undid: Carol\'s', { back: true, now: 1, before: 2, elsewhere: 1, takenLater: 1 }, RESTORE],
    ['two identical lines apart, Ben then Carol deleted one each, Ben undid: Ben\'s', { back: true, now: 1, before: 2, takenLater: 1 }, BACK],
    ['two identical lines apart, Ben then Carol deleted one each, Ben undid: Carol\'s', { back: false, now: 1, before: 1 }, RESTORE],
    ['Ben undid, then a copy elsewhere was deleted', { back: true, now: 1, before: 2, takenLater: 1 }, BACK],
    ['a copy elsewhere was deleted earlier and is still gone, then Ben undid: cannot be told from its undo', { back: true, now: 1, before: 1, elsewhere: 1 }, RESTORE],
    ['two people each deleted one of two identical lines, the first restored: the second', { back: true, now: 1, before: 1, restored: 1 }, RESTORE],
    ['the same, deleted in the other order', { back: true, now: 1, before: 2, restored: 1, takenLater: 1 }, RESTORE],
    ['Ben undid, a copy elsewhere was deleted and then restored', { back: true, now: 2, before: 2, restored: 1, takenLater: 1 }, BACK],
    ['Ben deleted both copies at once, one restored: the other', { back: true, now: 1, before: 2, restored: 1 }, RESTORE],
  ])('already back: %s', (_, copies, expected) => {
    expect(alreadyBack({ restored: 0, elsewhere: 0, takenLater: 0, ...copies })).toBe(expected);
  });

  it('restores one of two identical neighbouring lines Ben deleted: the other copy is not his line back', async () => {
    const { opened, ada, ben } = await shared();
    update(ada, () => $lines('Twice said.', 'Twice said.', 'End.'));
    await syncAll(ada, ben);
    await syncAll(ada, ben);
    update(ben, () => $getRoot().getChildren().find((n) => n.getTextContent() === 'Twice said.')!.remove());
    await syncAll(ben, ada);
    await settled(ada, ben);
    const [event] = await removals(opened);
    expect(await opened.dobj.exportMarkdown(), 'declared setup: one copy left').toContain('Twice said.');
    expect((await opened.dobj.removalRestored({ id: event!.id, passage: 0, byName: 'Ada', reviewer: ADA })).ok).toBe(true);
  });

  it('restores Carol\'s copy when Ben and then Carol each deleted one of two identical lines and Ben undid his', async () => {
    const { opened, ada, ben } = await shared();
    const carol = await LiveClient.open(opened, CAROL);
    onTestFinished(() => carol.dispose());
    update(ada, () => $lines('Twice said.', 'Twice said.', 'End.'));
    await syncAll(ada, ben, carol);
    await syncAll(ada, ben, carol);
    const copies = () => $getRoot().getChildren().filter((n) => n.getTextContent() === 'Twice said.');
    update(ben, () => copies()[0]!.remove());
    await syncAll(ben, ada, carol);
    await settled(ada, ben, carol);
    update(carol, () => copies()[0]!.remove());
    await syncAll(carol, ada, ben);
    await settled(ada, ben, carol);
    ben.undo.undo();
    await syncAll(ben, ada, carol);
    await syncAll(ben, ada, carol);
    const events = await removals(opened);
    const hers = events.find((event) => event.by === 'carol')!;
    expect(events.map((event) => event.by).sort(), 'declared setup').toEqual(['ben', 'carol']);
    expect(await opened.dobj.exportMarkdown(), 'declared setup: his copy is back').toContain('Twice said.');
    expect((await opened.dobj.removalRestored({ id: hers.id, passage: 0, byName: 'Ada', reviewer: ADA })).ok).toBe(true);
  });

  it('counts a passage in the note spacing aside, as isBack reads it', () => {
    const passage = { markdown: '| Pears | 5 |', context: { before: '| Apples | 3 |\n', after: '\n' }, cut: false };
    const note = 'Intro.\n\n| Fruit   | Qty |\n| ---     | --- |\n| Apples  | 3   |\n| Pears   | 5   |\n';
    expect(isBack(passage, note)).toBe(true);
    expect(occurrences(passage.markdown, note)).toBe(1);
    expect(occurrences('sss', 'a s s s b'), 'the letter s is a letter, not spacing').toBe(0);
  });

  it('takes a table row Ben undid as already back after another cell of its table changed', async () => {
    const { opened, ada, ben } = await shared();
    update(ada, () => $importNoteBody(['Intro.', '', '| Fruit | Qty |', '| --- | --- |', '| Apples | 3 |', '| Pears | 5 |', '', 'Pears line copy.', '', 'End.'].join('\n')));
    await syncAll(ada, ben);
    await syncAll(ada, ben);
    const cell = (words: string) => $getRoot().getAllTextNodes().find((text) => text.getTextContent() === words)!;
    update(ben, () => {
      let node: LexicalNode | null = cell('Pears');
      while (node && node.getType() !== 'tablerow') node = node.getParent();
      node!.remove();
    });
    await syncAll(ben, ada);
    await settled(ada, ben);
    const [event] = await removals(opened);
    expect(event!.passages[0]!.markdown).toContain('Pears');
    // Another cell grows, so the export pads the column differently; then Ben undoes his deletion.
    update(ada, () => cell('Apples').setTextContent('Apples, the green ones'));
    await syncAll(ada, ben);
    ben.undo.undo();
    await syncAll(ben, ada);
    await syncAll(ben, ada);
    const now = await opened.dobj.exportMarkdown();
    expect(now, 'declared setup: the row is back, padded anew').toContain('Pears');
    const claim = () => opened.dobj.removalRestored({ id: event!.id, passage: 0, byName: 'Ada', reviewer: ADA });
    expect(await claim(), 'back already, padding aside').toMatchObject({ ok: false, status: 409, reason: 'already-restored' });
  });

  // Known gap: words already back are found by their neighbours, so once both neighbours of an undone deletion change,
  // Restore is offered again and would add a second copy. Green once that is fixed: then make this an ordinary it.
  it.fails('takes words the deleter undid as back even after both their neighbours changed', async () => {
    const { opened, ada, ben } = await shared();
    update(ada, () => $importNoteBody(['Intro.', '', '| Fruit | Qty |', '| --- | --- |', '| Apples | 3 |', '| Pears | 5 |', '', 'Pears line copy.', '', 'End.'].join('\n')));
    await syncAll(ada, ben);
    await syncAll(ada, ben);
    const cell = (words: string) => $getRoot().getAllTextNodes().find((text) => text.getTextContent() === words)!;
    update(ben, () => {
      let node: LexicalNode | null = cell('Pears');
      while (node && node.getType() !== 'tablerow') node = node.getParent();
      node!.remove();
    });
    await syncAll(ben, ada);
    await settled(ada, ben);
    const [event] = await removals(opened);
    update(ada, () => cell('Apples').setTextContent('Apples, the green ones'));
    await syncAll(ada, ben);
    ben.undo.undo();
    await syncAll(ben, ada);
    await syncAll(ben, ada);
    update(ada, () => $getRoot().getChildren().find((n) => n.getTextContent() === 'Pears line copy.')!.remove());
    await syncAll(ada, ben);
    expect(await opened.dobj.removalRestored({ id: event!.id, passage: 0, byName: 'Ada', reviewer: ADA })).toMatchObject({ ok: false, status: 409, reason: 'already-restored' });
  });

  it('a copy of the line deleted elsewhere does not unblock a restore the deleter already undid', async () => {
    const { opened, ada, ben } = await shared();
    const carol = await LiveClient.open(opened, CAROL);
    onTestFinished(() => carol.dispose());
    update(ada, () => $lines('Copied words here.', 'Between them.', 'Copied words here.', 'End.'));
    await syncAll(ada, ben, carol);
    await syncAll(ada, ben, carol);
    const copies = () => $getRoot().getChildren().filter((n) => n.getTextContent() === 'Copied words here.');
    update(ben, () => copies()[0]!.remove());
    await syncAll(ben, ada, carol);
    await settled(ada, ben, carol);
    const [event] = await removals(opened);
    // Ben undoes his; Carol deletes the other copy.
    ben.undo.undo();
    await syncAll(ben, ada, carol);
    update(carol, () => copies()[1]!.remove());
    await syncAll(carol, ada, ben);
    await settled(ada, ben, carol);
    const claim = () => opened.dobj.removalRestored({ id: event!.id, passage: 0, byName: 'Ada', reviewer: ADA });
    expect(await claim(), 'his line is back: restoring it would make it twice').toMatchObject({ ok: false, status: 409, reason: 'already-restored' });
  });

  const NESTED = ['Intro.', '', '- item one', '- item two', '- item three', '', '| Fruit | Qty |', '| --- | --- |', '| Apples | 3 |', '| Pears | 5 |', '', ':::tabs', '=== One', 'Line A in a tab.', '', 'Line B in a tab.', '', '=== Two', 'Line C.', ':::', '', 'End.'].join('\n');
  for (const [kind, words, holder, container, markdown] of [
    ['a list item', 'item three', 'listitem', 'list', '- item three'],
    ['a table row', 'Pears', 'tablerow', 'table', '| Pears | 5 |'],
    ['a line in a tab', 'Line B in a tab.', 'paragraph', 'tab-panel', 'Line B in a tab.'],
  ] as const) {
    it('keeps the place of ' + kind + ' inside its own block, so it goes back there', async () => {
      const { opened, ada, ben } = await shared();
      update(ada, () => $importNoteBody(NESTED));
      await syncAll(ada, ben);
      await syncAll(ada, ben);
      update(ben, () => {
        let node: LexicalNode | null = $getRoot().getAllTextNodes().find((text) => text.getTextContent() === words) ?? null;
        while (node && node.getType() !== holder) node = node.getParent();
        node!.remove();
      });
      await syncAll(ben, ada);
      await settled(ada, ben);
      const [event, ...rest] = await removals(opened);
      expect(rest).toEqual([]);
      const passage = event!.passages[0]!;
      expect([passage.markdown.replace(/\s+/g, ' '), passage.whole]).toEqual([markdown, true]);
      const at = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(passage.place.inline!), opened.dobj.document);
      expect((at?.type as Y.XmlText | undefined)?.getAttribute('__type')).toBe(container);
    });
  }
});

describe("History's dot @p:mean-3", () => {
  it('shows when someone else changed the note since you last saw it, never for your own edits', async () => {
    const { opened, ada, ben } = await shared();
    const dot = async (reviewer: typeof ADA | typeof BEN, seen = false) => {
      const result = await opened.dobj.historySeen({ seen, reviewer });
      if (!result.ok) throw new Error('refused');
      return result.unseen;
    };
    // Both were here while it changed: Ada's pane leaving is seeing it.
    await ada.socket.deliver(presence(ada.doc.clientID));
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

  it('is not cleared by a session with no pane, as one sending unsent words in the background', async () => {
    const { opened, ada, ben } = await shared();
    const dot = async () => {
      const result = await opened.dobj.historySeen({ seen: false, reviewer: ADA });
      if (!result.ok) throw new Error('refused');
      return result.unseen;
    };
    await ada.socket.deliver(presence(ada.doc.clientID));
    await ada.socket.drop();
    vi.advanceTimersByTime(10_000);
    update(ben, () => $text($last()).setTextContent('Second line Ada typed, and Ben added this.'));
    await syncAll(ben);
    expect(await dot()).toBe(true);
    await ada.reconnect();
    await syncAll(ada, ben);
    vi.advanceTimersByTime(10_000);
    await ada.socket.drop();
    expect(await dot(), 'she never saw it').toBe(true);
  });
});
