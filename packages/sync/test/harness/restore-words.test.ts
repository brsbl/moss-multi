// T9.58f (T9.64): what the server's own comment records show after a restore rewrites the text a comment sits on. The
// text edit keeps a word or replaces it whole, so a comment stays on its own words or is listed detached with its old
// words; it is never left on stray letters of other words (ruling 18). And a paragraph edited between paragraphs that
// share nothing with it keeps its comment, while a short line whose words reappear elsewhere pairs as it does today.
import { $getRoot, $parseSerializedNode } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { anchorText, encodePosition, liveUnits, type Anchor } from '@moss-multi/core/anchor-frame';
import { bodyState } from '../../src/reconcile.ts';
import { captureRestoreBase } from '../../src/restore-base.ts';
import { exportDocMarkdown, importBody } from '../../src/server-doc.ts';
import { openDoc, start } from './do-harness.ts';
import { LiveClient, syncAll } from './live-client.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const ADA = { id: 'ada', role: 'editor' as const };

/**
 * A note whose saved version reads `after` and whose body now reads `before`, with a comment on each quote (the first
 * `quote` after `token`); then the version restored. Returns what each comment covers afterwards, null when detached.
 */
async function restored(before: string, after: string, quotes: Array<[id: string, token: string, quote: string]>): Promise<Record<string, string | null>> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada', markdown: `${after}\n` });
  const ada = await LiveClient.open(opened, ADA);
  onTestFinished(() => ada.dispose());
  const saved = await opened.dobj.saveVersion({ name: 'V', reviewer: ADA });
  if (!saved.ok) throw new Error(saved.reason);
  // The whole body replaced by `before`'s blocks, as a paste over everything would.
  const fresh = new Y.Doc();
  importBody(fresh, before);
  const blocks = bodyState(fresh).root.children;
  ada.editor.update(() => {
    const root = $getRoot();
    const old = root.getChildren();
    for (const json of blocks) root.append($parseSerializedNode(json));
    for (const node of old) node.remove();
  }, { discrete: true });
  if (ada.errors.length) throw ada.errors[0];
  await syncAll(ada);
  await syncAll(ada);
  const doc = opened.dobj.document;
  expect(exportDocMarkdown(doc)).toBe(before);
  for (const [id, token, quote] of quotes) {
    const { text, units } = liveUnits(doc);
    const at = text.indexOf(quote, text.indexOf(token));
    expect(at, `"${quote}" follows "${token}"`).toBeGreaterThanOrEqual(0);
    const anchor = { kind: 'text' as const, start: encodePosition(units[at]!, 0), end: encodePosition(units[at + quote.length - 1]!, -1) };
    expect(await opened.dobj.createComment({ author: 'ada', id, text: id, anchor })).toMatchObject({ ok: true, quote });
  }
  await syncAll(ada);
  expect(await opened.dobj.restoreVersion({ base: { ...captureRestoreBase(ada.doc, ada.payloads), age: 0 }, id: saved.version.id, reviewer: ADA })).toMatchObject({ ok: true });
  expect(exportDocMarkdown(doc)).toBe(after);
  return Object.fromEntries(quotes.map(([id]) => {
    const anchor = doc.getMap<Anchor>('comments').get(`a:${id}`)!;
    return [id, anchor.status === 'anchored' ? anchorText(doc, anchor) : null];
  }));
}

describe('T9.58f a restore leaves no comment on stray letters or on other words @p:mean-3', () => {
  it('one sentence replaced in a paragraph that stays: its comment is detached, the comment on the sentence that stays is kept', async () => {
    expect(await restored(
      'Intro.\n\nSummary: the launch moves to May. Notes from the call.\n\nTail line.',
      'Intro.\n\nSummary: the launch moves to May. Next steps are with Sam.\n\nTail line.',
      [['summary', 'Summary', 'the launch moves to May'], ['call', 'Notes', 'the call']],
    )).toEqual({ summary: 'the launch moves to May', call: null });
  });

  it('a paragraph replaced by an unrelated one: both of its comments are detached', async () => {
    expect(await restored(
      'Intro.\n\nNotes from the call\n\nTail line.',
      'Intro.\n\nNext steps are with Sam\n\nTail line.',
      [['notes', 'Notes', 'Notes'], ['call', 'Notes', 'the call']],
    )).toEqual({ notes: null, call: null });
  });

  it('three sentences replaced by three unrelated ones that share "the" and "is": every comment is detached', async () => {
    expect(await restored(
      'Intro.\n\nWe spoke to the vendor and it is clear that the date is at risk. There is a plan to move the team to the new office in the spring. The audit found three open issues in the billing code.\n\nTail line.',
      'Intro.\n\nIt is too early to say if the budget is enough for the year. The plan is to hire two engineers and a designer in the autumn. Our support queue doubled after the last release went out.\n\nTail line.',
      [['vendor', 'We spoke', 'the vendor'], ['risk', 'We spoke', 'the date is at risk'], ['code', 'The audit', 'the billing code']],
    )).toEqual({ vendor: null, risk: null, code: null });
  });

  it('a word replaced by another word detaches its comment; a corrected word keeps it (ruling 23)', async () => {
    expect(await restored('Opening words.\n\n## Tent\n\nTail line.', 'Opening words.\n\n## Toast\n\nTail line.', [['word', 'Tent', 'Tent']])).toEqual({ word: null });
    expect(await restored('Opening words.\n\n## Teh plan\n\nTail line.', 'Opening words.\n\n## The plans\n\nTail line.', [['plan', 'Teh', 'plan'], ['both', 'Teh', 'Teh plan']]))
      .toEqual({ plan: 'plan', both: 'The plan' });
  });

  it('a summary edited between two dropped and two added paragraphs keeps its comment on its own words', async () => {
    expect(await restored(
      'Notes from the call\n\nOpen points from last week\n\nSummary: the launch moves to May.\n\nTail line.',
      'Summary, first draft: the launch moves to May, we think.\n\nNext steps are with Sam\n\nBudget review is on Friday\n\nTail line.',
      [['summary', 'Summary', 'the launch moves to May'], ['call', 'Notes', 'the call']],
    )).toEqual({ summary: 'the launch moves to May', call: null });
  });

  it('a line removed above a paragraph in which one word changes: the paragraph keeps its comment, the line\'s is detached, as today', async () => {
    expect(await restored(
      'Next steps\n\nThe next steps are with Sam: call the vendor on Friday and confirm the date.\n\nTail line.',
      'The next steps are with Sam: call the vendor on Monday and confirm the date.\n\nTail line.',
      [['para', 'The next', 'call the vendor'], ['line', 'Next steps', 'Next steps']],
    )).toEqual({ para: 'call the vendor', line: null });
  });
});
