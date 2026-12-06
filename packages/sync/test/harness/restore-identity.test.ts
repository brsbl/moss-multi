// T9.64 (identity first): a restore pairs each block of the version with the item the version recorded for it, and
// a paired text is edited word by word, so a comment stays on its own words or is listed Detached, never on another
// paragraph's words or on the letters of a replaced word; a co-editor's late words stay in the block they were typed
// in when the restore keeps it. A push has no block identity: it pairs as before, and its paired texts are edited
// word by word too. A file pushed as a suggestion that rewords a paragraph can be previewed and accepted.
import { $getRoot, $isElementNode, $isTextNode, $parseSerializedNode, type ElementNode, type LexicalNode, type TextNode } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { anchorText, liveUnits, mintAnchor, type Anchor } from '@moss-multi/core/anchor-frame';
import { describeHunks } from '@moss-multi/core/suggest/describe';
import { sha256Hex } from '../../src/doc/bases.ts';
import { bodyState } from '../../src/reconcile.ts';
import { captureRestoreBase } from '../../src/restore-base.ts';
import { exportDocMarkdown, importBody } from '../../src/server-doc.ts';
import { openDoc, start, type Opened } from './do-harness.ts';
import { LiveClient, syncAll } from './live-client.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const ADA = { id: 'ada', role: 'editor' as const };
const TAIL = 'Tail line.';

async function note(markdown: string): Promise<{ opened: Opened; ada: LiveClient; ben: LiveClient }> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada', markdown });
  const ada = await LiveClient.open(opened, { id: 'ada', role: 'editor' });
  const ben = await LiveClient.open(opened, { id: 'ben', role: 'editor' });
  onTestFinished(() => {
    ada.dispose();
    ben.dispose();
  });
  return { opened, ada, ben };
}

async function settle(...clients: LiveClient[]): Promise<void> {
  await syncAll(...clients);
  await syncAll(...clients);
}

function update(client: LiveClient, fn: () => void): void {
  client.editor.update(fn, { discrete: true });
  if (client.errors.length) throw client.errors[0];
}

/** Comment `id` on the first `quote` after `token`. */
async function commentOn(opened: Opened, id: string, token: string, quote: string): Promise<void> {
  const { text, units } = liveUnits(opened.dobj.document);
  const at = text.indexOf(quote, text.indexOf(token));
  if (text.indexOf(token) < 0 || at < 0) throw new Error(`"${token}" then "${quote}" is not in ${JSON.stringify(text)}`);
  const minted = mintAnchor(units[at]!, units[at + quote.length - 1]!, 'text');
  const made = await opened.dobj.createComment({ author: 'ada', id, text: `comment ${id}`, anchor: { kind: 'text', start: minted.start, end: minted.end } });
  if (!made.ok) throw new Error(`create ${id}: ${made.status} ${made.error}`);
}

/** What comment `id` covers now, without the late words typed into it; null when it is listed Detached. */
function covers(doc: Y.Doc, id: string): string | null {
  const anchor = doc.getMap<Anchor>('comments').get(`a:${id}`);
  if (!anchor || anchor.status !== 'anchored') return null;
  const text = anchorText(doc, anchor);
  return text === null ? null : text.replace(/ ?LATE\d/g, '');
}

function $textWith(needle: string): TextNode {
  const find = (node: LexicalNode): TextNode | null => {
    if ($isTextNode(node)) return node.getTextContent().includes(needle) ? node : null;
    if ($isElementNode(node)) for (const child of node.getChildren()) {
      const found = find(child);
      if (found) return found;
    }
    return null;
  };
  const found = find($getRoot());
  if (!found) throw new Error(`no text node holds "${needle}"`);
  return found;
}

const blocksOf = (markdown: string) => {
  const doc = new Y.Doc();
  importBody(doc, markdown);
  return bodyState(doc).root.children;
};

/**
 * The note edited by hand from the version (`after`) into `before`: each pair (index in `before`, index in the
 * version) keeps the version's block and retypes its one text; every other version block is deleted and every other
 * block of `before` is written new.
 */
function editInto(client: LiveClient, before: string, pairs: Array<[number, number]>): void {
  const fresh = blocksOf(before);
  const texts = before.split('\n\n').map((block) => block.replace(/^#+ /, ''));
  update(client, () => {
    const root = $getRoot();
    const old = root.getChildren();
    const kept = new Map(pairs.map(([l, t]) => [l, old[t]! as ElementNode]));
    const order: LexicalNode[] = fresh.map((json, l) => {
      const node = kept.get(l);
      if (!node) return $parseSerializedNode(json);
      const text = node.getFirstChild();
      if ($isTextNode(text) && text.getTextContent() !== texts[l]) text.setTextContent(texts[l]!);
      return node;
    });
    for (const node of old) if (!order.includes(node)) node.remove();
    let prev: LexicalNode | null = null;
    for (const node of order) {
      if (node.getParent() === null) {
        if (prev) prev.insertAfter(node);
        else root.getFirstChild()?.insertBefore(node) ?? root.append(node);
      }
      prev = node;
    }
  });
}

interface RestoreCase {
  name: string;
  /** The version. */
  after: string;
  /** The live note, edited from the version. */
  before: string;
  pairs: Array<[number, number]>;
  /** The comment on the block the restore keeps, and its words. */
  kept: [token: string, quote: string];
  /** Where a co-editor types just before the restore: inside the kept block. */
  late: string;
}

const RESTORES: RestoreCase[] = [
  {
    name: 'two paragraphs dropped above an edited summary, two added below it (P3)',
    after: ['Summary, first draft: the launch moves to May, we think.', 'Next steps are with Sam', 'Budget review is on Friday', TAIL].join('\n\n'),
    before: ['Notes from the call', 'Open points from last week', 'Summary: the launch moves to May.', TAIL].join('\n\n'),
    pairs: [[2, 0], [3, 3]],
    kept: ['Summary', 'the launch moves to May'],
    late: 'the launch',
  },
  {
    name: 'two sentences dropped above an edited summary, two others added below it (C2)',
    after: ['Summary, first draft: the launch moves to May, we think.', 'It is too early to say if the budget is enough for the year.', 'The plan is to hire two engineers and a designer in the autumn.', TAIL].join('\n\n'),
    before: ['We spoke to the vendor and it is clear that the date is at risk.', 'There is a plan to move the team to the new office in the spring.', 'Summary: the launch moves to May.', TAIL].join('\n\n'),
    pairs: [[2, 0], [3, 3]],
    kept: ['Summary', 'the launch moves to May'],
    late: 'the launch',
  },
  {
    name: 'a line removed above a paragraph whose day changes (X1)',
    after: ['The next steps are with Sam: call the vendor on Monday and confirm the date.', TAIL].join('\n\n'),
    before: ['Next steps', 'The next steps are with Sam: call the vendor on Friday and confirm the date.', TAIL].join('\n\n'),
    pairs: [[1, 0], [2, 1]],
    kept: ['The next', 'call the vendor'],
    late: 'call the',
  },
];

describe('T9.64 a restore pairs blocks by the items the version recorded', () => {
  for (const test of RESTORES) {
    it(`keeps the edited block, its comment and a co-editor's late words: ${test.name}`, async () => {
      const { opened, ada, ben } = await note(`${test.after}\n`);
      const doc = opened.dobj.document;
      const saved = await opened.dobj.saveVersion({ name: 'V', reviewer: ADA });
      if (!saved.ok) throw new Error(saved.reason);
      editInto(ada, test.before, test.pairs);
      await settle(ada, ben);
      expect(exportDocMarkdown(doc)).toBe(test.before);
      await commentOn(opened, 'kept', ...test.kept);
      const others = test.before.split('\n\n').map((block, l) => [l, block] as const).filter(([l]) => !test.pairs.some(([k]) => k === l));
      for (const [l, block] of others) await commentOn(opened, `other${l}`, block.slice(0, 6), block.split(' ').slice(-2).join(' ').replace(/\.$/, ''));
      await settle(ada, ben);
      const base = captureRestoreBase(ada.doc, ada.payloads);
      update(ben, () => {
        const node = $textWith(test.late);
        node.spliceText(node.getTextContent().indexOf(test.late) + test.late.length, 0, ' LATE0');
      });
      const result = await opened.dobj.restoreVersion({ id: saved.version.id, reviewer: ADA, base: { ...base, age: 0 } });
      expect(result.ok).toBe(true);
      expect(exportDocMarkdown(doc)).toBe(test.after);
      expect(covers(doc, 'kept')).toBe(test.kept[1]);
      // A comment on a block the version does not have is listed Detached: none ends on other words.
      for (const [l] of others) expect(covers(doc, `other${l}`)).toBeNull();
      await settle(ben, ada);
      await settle(ada, ben);
      const landed = exportDocMarkdown(doc).split('\n\n');
      const keptAt = test.pairs[0]![1];
      expect(landed[keptAt]).toContain('LATE0');
      expect(landed.filter((block) => block.includes('LATE0'))).toHaveLength(1);
    });
  }
});

describe('T9.64 a paired text is edited word by word', () => {
  const PUSHES: Array<[name: string, before: string, after: string, token: string, quote: string]> = [
    ['a paragraph replaced by an unrelated one', ['Intro.', 'Notes from the call', TAIL].join('\n\n'), ['Intro.', 'Next steps are with Sam', TAIL].join('\n\n'), 'Notes', 'the call'],
    ['a one-word heading replaced by another word', ['Opening words.', '## Tent', TAIL].join('\n\n'), ['Opening words.', '## Toast', TAIL].join('\n\n'), 'Tent', 'Tent'],
    ['one sentence of a paragraph replaced', ['Intro.', 'Summary: the launch moves to May. Notes from the call.', TAIL].join('\n\n'), ['Intro.', 'Summary: the launch moves to May. Next steps are with Sam.', TAIL].join('\n\n'), 'Notes', 'the call'],
  ];
  for (const [name, before, after, token, quote] of PUSHES) {
    it(`lists a comment on replaced words Detached after a push: ${name}`, async () => {
      const { opened, ada, ben } = await note(`${before}\n`);
      await commentOn(opened, 'c', token, quote);
      await settle(ada, ben);
      const pulled = await opened.dobj.exportMarkdown();
      const pushed = await opened.dobj.push({ newText: `${after}\n`, baseHash: await sha256Hex(pulled), baseText: pulled, force: true, reviewer: ADA });
      expect(pushed.ok).toBe(true);
      expect(exportDocMarkdown(opened.dobj.document)).toBe(after);
      expect(covers(opened.dobj.document, 'c')).toBeNull();
    });
  }

  it('keeps a comment on a corrected word (Teh plan to The plans)', async () => {
    const before = ['Opening words.', '## Teh plan', TAIL].join('\n\n');
    const after = ['Opening words.', '## The plans', TAIL].join('\n\n');
    const { opened, ada, ben } = await note(`${before}\n`);
    await commentOn(opened, 'c', 'Teh', 'plan');
    await settle(ada, ben);
    const pulled = await opened.dobj.exportMarkdown();
    const pushed = await opened.dobj.push({ newText: `${after}\n`, baseHash: await sha256Hex(pulled), baseText: pulled, force: true, reviewer: ADA });
    expect(pushed.ok).toBe(true);
    expect(covers(opened.dobj.document, 'c')).toBe('plan');
  });
});

describe('T9.64 a reworded paragraph pushed as a suggestion', () => {
  const START = ['Intro.', 'Alpha beta gamma delta epsilon.', 'Second paragraph stays.', TAIL].join('\n\n');
  const PUSHED: Array<[string, string]> = [
    ['reworded, some of its words kept', START.replace('Alpha beta gamma delta epsilon.', 'Alpha first, then beta and gamma; delta stays.')],
    ['rewritten whole', START.replace('Alpha beta gamma delta epsilon.', 'Nothing here is as it was before')],
    ['one word replaced', START.replace('beta', 'BETA')],
  ];
  for (const [name, after] of PUSHED) {
    it(`can be previewed and accepted: ${name}`, async () => {
      const { opened } = await note(`${START}\n`);
      const pulled = await opened.dobj.exportMarkdown();
      const pushed = await opened.dobj.push({
        newText: `${after}\n`, baseHash: await sha256Hex(pulled), baseText: pulled, force: true, suggest: true, authorName: 'Scribe',
        reviewer: { id: 'agent-1', role: 'suggester' }, actor: { kind: 'agent', principalId: 'agent-1', sessionId: null, shareToken: null },
      });
      if (!pushed.ok || !('suggestionId' in pushed) || !pushed.suggestionId) throw new Error(`push: ${JSON.stringify(pushed)}`);
      const shown = await opened.dobj.previewSuggestion({ id: pushed.suggestionId, reviewer: ADA });
      // The rows the suggestion card shows.
      console.log(`T9.64-CARD ${JSON.stringify({ name, preview: shown.ok ? 'ok' : shown, rows: shown.ok ? describeHunks(shown.hunks).map((row) => ({ kind: row.kind, text: row.text, ...(row.note ? { note: row.note } : {}) })) : null })}`);
      expect(shown.ok).toBe(true);
      if (!shown.ok) return;
      const accepted = await opened.dobj.acceptSuggestion({ id: pushed.suggestionId, reviewer: ADA, previewHash: shown.hash, digest: shown.digest });
      expect(accepted.ok).toBe(true);
      expect(exportDocMarkdown(opened.dobj.document)).toBe(after);
    });
  }
});
