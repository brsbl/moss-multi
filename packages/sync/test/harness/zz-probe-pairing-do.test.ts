// PROBE (T9.58f reconcile-pairing-2; never merged): the fixed cases of paragraphs and headings through the real DocDO,
// as a restore and as a push, with comments read from the server's own anchor records and a second client whose
// words were typed before the write and are delivered after it (or, for a restore, are already held by the server).
import { $getRoot, $isElementNode, $isTextNode, $parseSerializedNode, type LexicalNode, type TextNode } from 'lexical';
import { afterEach, beforeEach, describe, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { anchorText, liveUnits, mintAnchor, type Anchor } from '@moss-multi/core/anchor-frame';
import { PROBE, type EditMode, type PairMode } from '@moss-multi/core/reconcile';
import { decodeRelPos } from '@moss-multi/core/tree-anchor';
import { describeHunks } from '@moss-multi/core/suggest/describe';
// This layer has no push: a stand-in for the push's hash, never reached by a restore.
const sha256Hex = async (text: string) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex');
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
const say = (tag: string, value: unknown) => console.log(`PROBE-${tag} ${JSON.stringify(value)}`);
const CONFIGS = (process.env.PROBE_DO_CONFIGS || 'stock,kept:whole,ruled:words,ruled:gated').split(',');
/** The text edit alone, under the pairing as it is. */
const EDIT_CONFIGS = (process.env.PROBE_DO_EDIT_CONFIGS || 'stock,stock:whole,stock:words,stock:gated').split(',');

async function under<T>(name: string, run: () => Promise<T>): Promise<T> {
  const [mode, unrelated = 'diff', state] = name.split(':');
  const before = { mode: PROBE.mode, unrelated: PROBE.unrelated, stateUpdatable: PROBE.stateUpdatable, retryToday: PROBE.retryToday };
  Object.assign(PROBE, { mode: mode as PairMode, unrelated: unrelated as EditMode, stateUpdatable: state === 'state', retryToday: state === 'retry' });
  try {
    return await run();
  } finally {
    Object.assign(PROBE, before);
  }
}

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

type Mark = [id: string, token: string, quote: string];

async function commentOn(opened: Opened, [id, token, quote]: Mark): Promise<void> {
  const { text, units } = liveUnits(opened.dobj.document);
  const from = text.indexOf(token);
  const at = text.indexOf(quote, from);
  if (from < 0 || at < 0) throw new Error(`"${token}" then "${quote}" is not in ${JSON.stringify(text)}`);
  const minted = mintAnchor(units[at]!, units[at + quote.length - 1]!, 'text');
  const made = await opened.dobj.createComment({ author: 'ada', id, text: `comment ${id}`, anchor: { kind: 'text', start: minted.start, end: minted.end } });
  if (!made.ok) throw new Error(`create ${id}: ${made.status} ${made.error}`);
}

/** Each comment's record and the text its anchor covers now, with 14 characters either side. */
function comments(doc: Y.Doc, ids: string[]): Record<string, unknown> {
  const { text, units } = liveUnits(doc);
  const out: Record<string, unknown> = {};
  for (const id of ids) {
    const anchor = doc.getMap<Anchor>('comments').get(`a:${id}`);
    if (!anchor) {
      out[id] = 'no record';
      continue;
    }
    const covers = anchor.status === 'anchored' ? anchorText(doc, anchor) : null;
    let around: string | null = null;
    if (covers !== null) {
      const startId = decodeRelPos(anchor.start).item;
      const at = startId ? units.findIndex((unit) => unit.item.id.client === startId.client && unit.item.id.clock + unit.off === startId.clock) : -1;
      if (at >= 0) around = `${text.slice(Math.max(0, at - 14), at)}[${text.slice(at, at + covers.length)}]${text.slice(at + covers.length, at + covers.length + 14)}`;
    }
    out[id] = { status: anchor.status, quote: anchor.quote, covers, around, verdict: anchor.status !== 'anchored' ? 'Detached' : covers === anchor.quote ? 'on its own words' : 'ON OTHER TEXT' };
  }
  return out;
}

const blocksOf = (markdown: string) => {
  const doc = new Y.Doc();
  importBody(doc, markdown);
  return bodyState(doc).root.children;
};

function update(client: LiveClient, fn: () => void): void {
  client.editor.update(fn, { discrete: true });
  if (client.errors.length) throw client.errors[0];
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

/** The whole body replaced by `markdown`'s blocks, as a paste over everything would. */
function replaceAll(client: LiveClient, markdown: string): void {
  const fresh = blocksOf(markdown);
  update(client, () => {
    const root = $getRoot();
    const old = root.getChildren();
    for (const json of fresh) root.append($parseSerializedNode(json));
    for (const node of old) node.remove();
  });
}

interface Case {
  name: string;
  before: string;
  after: string;
  marks: Mark[];
  /** Where the second client types: after each needle, in the text node holding it. */
  peers: string[];
  /** A case of the text edit alone: nothing crosses, so the pairing does not decide it. */
  editOnly?: boolean;
}

const TAIL = 'Tail line.';
const OLD_SENTENCES = ["We spoke to the vendor and it is clear that the date is at risk.", "There is a plan to move the team to the new office in the spring.", "The audit found three open issues in the billing code.", "Sam will draft the launch note and send it to the whole team.", "Kim owns the pricing page and needs the final numbers from finance.", "The board meets on the first Monday of the month."];
const NEW_SENTENCES = ["It is too early to say if the budget is enough for the year.", "The plan is to hire two engineers and a designer in the autumn.", "Our support queue doubled after the last release went out.", "Nobody has looked at the importer since the rewrite began.", "The lease on the second floor ends when the summer is over.", "Travel for the offsite is booked through the usual agency."];
const CASES: Case[] = [
  {
    name: 'U: one paragraph replaced by an unrelated one, nothing crossing',
    before: ['Intro.', 'Notes from the call', TAIL].join('\n\n'),
    after: ['Intro.', 'Next steps are with Sam', TAIL].join('\n\n'),
    marks: [['call', 'Notes', 'the call'], ['notes', 'Notes', 'Notes']],
    peers: ['Notes from'],
    editOnly: true,
  },
  {
    name: 'P3: three paragraphs; two dropped above an edited summary, two added below it',
    before: ['Notes from the call', 'Open points from last week', 'Summary: the launch moves to May.', TAIL].join('\n\n'),
    after: ['Summary, first draft: the launch moves to May, we think.', 'Next steps are with Sam', 'Budget review is on Friday', TAIL].join('\n\n'),
    marks: [['summary', 'Summary', 'the launch moves to May'], ['call', 'Notes', 'the call']],
    peers: ['the launch', 'Notes from'],
  },
  {
    name: 'C2: prose; two sentences dropped above an edited summary, two other sentences added below it',
    before: ['We spoke to the vendor and it is clear that the date is at risk.', 'There is a plan to move the team to the new office in the spring.', 'Summary: the launch moves to May.', TAIL].join('\n\n'),
    after: ['Summary, first draft: the launch moves to May, we think.', 'It is too early to say if the budget is enough for the year.', 'The plan is to hire two engineers and a designer in the autumn.', TAIL].join('\n\n'),
    marks: [['summary', 'Summary', 'the launch moves to May'], ['vendor', 'We spoke', 'the vendor']],
    peers: ['the launch', 'We spoke'],
  },
  {
    name: 'H: a heading above a paragraph changed at both ends; the target has a retitled heading below it',
    before: ['## Plan for May', 'Summary: the launch moves to May', TAIL].join('\n\n'),
    after: ['Draft summary: the launch moves to May, maybe', '## Budget for May', TAIL].join('\n\n'),
    marks: [['summary', 'Summary', 'the launch moves to May'], ['heading', 'Plan', 'for May']],
    peers: ['the launch', 'Plan'],
  },
  {
    name: 'S: two edited paragraphs that swapped order (a long one and a short one)',
    before: ['Intro.', 'The launch moves to May because the vendor needs four more weeks for the audit.', 'Budget is fine.', TAIL].join('\n\n'),
    after: ['Intro.', 'Budget is fine, mostly.', 'In short: the launch moves to May because the vendor needs four more weeks.', TAIL].join('\n\n'),
    marks: [['long', 'The launch', 'the vendor needs four more weeks'], ['short', 'Budget', 'is fine']],
    peers: ['the vendor', 'Budget is'],
  },
  {
    name: 'U2: one sentence of a paragraph replaced by an unrelated one, the rest kept',
    before: ['Intro.', 'Summary: the launch moves to May. Notes from the call.', TAIL].join('\n\n'),
    after: ['Intro.', 'Summary: the launch moves to May. Next steps are with Sam.', TAIL].join('\n\n'),
    marks: [['summary', 'Summary', 'the launch moves to May'], ['call', 'Notes', 'the call']],
    peers: ['Notes from'],
    editOnly: true,
  },

  {
    name: 'X1: the line "Next steps" removed above a paragraph in which "Friday" becomes "Monday"; nothing added',
    before: ['Intro.', 'Next steps', 'The next steps are with Sam: call the vendor on Friday and confirm the date.', TAIL].join('\n\n'),
    after: ['Intro.', 'The next steps are with Sam: call the vendor on Monday and confirm the date.', TAIL].join('\n\n'),
    marks: [['para', 'The next', 'call the vendor'], ['line', 'Next steps', 'Next steps']],
    peers: ['call the', 'Next steps'],
  },
  {
    name: 'X4: "To do" dropped above heading "Launch plan for May" (to "Launch plan"); a paragraph added below',
    before: ['To do', '## Launch plan for May', TAIL].join('\n\n'),
    after: ['## Launch plan', 'Kim has to do the pricing page and to send it to finance.', TAIL].join('\n\n'),
    marks: [['heading', 'Launch', 'Launch plan'], ['todo', 'To do', 'To do']],
    peers: ['Launch plan', 'To do'],
  },
  {
    name: 'X6: heading "Plan" gains "for May"; "Open questions" dropped above, a paragraph added below',
    before: ['Open questions', '## Plan', TAIL].join('\n\n'),
    after: ['## Plan for May', 'Two questions are still open: who signs the order, and when.', TAIL].join('\n\n'),
    marks: [['heading', 'Plan', 'Plan'], ['open', 'Open', 'Open questions']],
    peers: ['Plan', 'Open'],
  },
  {
    name: 'Y1: the label "Launch date" removed above its own short paragraph, whose date changes; nothing added',
    before: ['Intro.', 'Launch date', 'Launch date: 12 May', TAIL].join('\n\n'),
    after: ['Intro.', 'Launch date: 19 May', TAIL].join('\n\n'),
    marks: [['para', 'Launch date:', 'Launch date'], ['label', 'Intro.', 'Launch date']],
    peers: ['date: 12', 'Launch date'],
  },
  {
    name: 'R: one paragraph reworded, nothing crossing (the suggestion card)',
    before: ['Intro.', 'Sam will draft the launch note and send it to the whole team before the review on Friday.', TAIL].join('\n\n'),
    after: ['Intro.', 'Sam drafts the launch note and sends it to the team before the Friday review.', TAIL].join('\n\n'),
    marks: [['launch', 'Sam will', 'the launch note'], ['review', 'Sam will', 'the review on Friday']],
    peers: ['the launch'],
  },
  {
    name: 'D1: a heading gains two words; an unrelated paragraph dropped above it, another added below',
    before: ['The vendor missed the end of the quarter.', '## Launch plan', TAIL].join('\n\n'),
    after: ['## Launch plan for May', 'The budget is fine until the end of the year.', TAIL].join('\n\n'),
    marks: [['heading', 'Launch', 'Launch plan'], ['vendor', 'The vendor', 'the end of the quarter']],
    peers: ['Launch', 'The vendor'],
  },
  {
    name: 'D6: heading "Goals" corrected to "Goal"; the paragraph under it dropped, an unrelated one added above it',
    before: ['## Goals', 'We met the vendor on Monday.', TAIL].join('\n\n'),
    after: ['Kim joins the team in June.', '## Goal', TAIL].join('\n\n'),
    marks: [['heading', 'Goals', 'Goal'], ['vendor', 'We met', 'the vendor']],
    peers: ['Goals', 'We met'],
  },
  {
    name: 'D7: heading "2025" to "2026"; a list dropped below it, another added above',
    before: ['## 2025', '- Ship the importer\n- Hire a designer', TAIL].join('\n\n'),
    after: ['- Close the books\n- Renew the lease', '## 2026', TAIL].join('\n\n'),
    marks: [['heading', '2025', '2025'], ['list', 'Ship', 'the importer']],
    peers: ['2025', 'Ship the'],
  },
  {
    name: 'N: one paragraph replaced by an unrelated one that begins with the same word',
    before: ['Intro.', 'The plan slipped by a month', TAIL].join('\n\n'),
    after: ['Intro.', 'The budget holds for now', TAIL].join('\n\n'),
    marks: [['theplan', 'The plan', 'The plan'], ['slipped', 'The plan', 'slipped by a month']],
    peers: ['slipped by'],
    editOnly: true,
  },
  ...([
    ['Plan', 'Plans', 'Plan'], ['Intro', 'Introduction', 'Intro'], ['Importnat', 'Important', 'Importnat'], ['Teh plan', 'The plans', 'plan'], ['Teh', 'The', 'Teh'],
    ['Fix typos', 'Fixed typo', 'Fix'], ['Tent', 'Toast', 'Tent'], ['Done', 'Doing', 'Done'], ['12', '13', '12'],
    ['Ask Kim', 'Ask Tim', 'Kim'], ['Monday', 'Sunday', 'Monday'], ['100 hours', '900 hours', '100'], ['Tent', 'Test', 'Tent'], ['2025', '2026', '2025'],
    ['Organisation', 'Organization', 'Organisation'], ['Zoe', 'Zoë', 'Zoe'],
  ] as const).map(([from, to, quote], k): Case => ({
    name: `Q${k + 1}: heading "${from}" rewritten as "${to}", nothing crossing`,
    before: ['Opening words.', `## ${from}`, TAIL].join('\n\n'),
    after: ['Opening words.', `## ${to}`, TAIL].join('\n\n'),
    marks: [['word', from.split(' ')[0]!, quote], ['whole', from.split(' ')[0]!, from]],
    peers: [from],
    editOnly: true,
  })),
  ...([1, 3, 6] as const).map((count): Case => ({
    name: `Z${count}: ${count} sentence${count > 1 ? 's' : ''} replaced by ${count} unrelated one${count > 1 ? 's' : ''}, nothing crossing`,
    before: ['Opening words.', OLD_SENTENCES.slice(0, count).join(' '), TAIL].join('\n\n'),
    after: ['Opening words.', NEW_SENTENCES.slice(0, count).join(' '), TAIL].join('\n\n'),
    marks: [['vendor', 'We spoke', 'the vendor'], ['risk', 'We spoke', 'the date is at risk'], ['last', OLD_SENTENCES[count - 1]!.slice(0, 8), OLD_SENTENCES[count - 1]!.split(' ').slice(-3).join(' ').replace('.', '')]],
    peers: count === 1 ? ['We spoke'] : ['We spoke', OLD_SENTENCES[count - 1]!.split(' ').slice(0, 3).join(' ')],
    editOnly: true,
  })),
];

type Form = 'push' | 'push-held' | 'restore' | 'restore-held' | 'suggest';

async function drive(test: Case, form: Form, config: string): Promise<void> {
  // A restore lands the version (`after`) on the live note (`before`); a push lands the file (`after`) on it.
  const pushes = form === 'push' || form === 'push-held' || form === 'suggest';
  const { opened, ada, ben } = await note(`${pushes ? test.before : test.after}\n`);
  const doc = opened.dobj.document;
  let versionId = '';
  if (!pushes) {
    const saved = await opened.dobj.saveVersion({ name: 'V', reviewer: ADA });
    if (!saved.ok) throw new Error(saved.reason);
    versionId = saved.version.id;
    replaceAll(ada, test.before);
    await settle(ada, ben);
  }
  const liveMd = exportDocMarkdown(doc);
  for (const mark of test.marks) await commentOn(opened, mark);
  await settle(ada, ben);
  const ids = test.marks.map(([id]) => id);
  const beforeWrite = comments(doc, ids);
  const base = captureRestoreBase(ada.doc, ada.payloads);
  // What an agent pulled before the second client typed (push-held pushes a file made from this).
  const pulledEarly = await opened.dobj.exportMarkdown();
  test.peers.forEach((needle, k) => {
    update(ben, () => {
      const node = $textWith(needle);
      node.spliceText(node.getTextContent().indexOf(needle) + needle.length, 0, ` PEER${k}`);
    });
  });
  if (form === 'restore-held' || form === 'push-held') await settle(ben);
  const heldBeforeWrite = exportDocMarkdown(doc);
  let hunks: unknown;
  const result = await under(config, async () => {
    if (form === 'suggest') {
      // The file is pushed as a suggestion by an agent; Ada reads its preview and accepts it.
      const pulled = await opened.dobj.exportMarkdown();
      const pushed = await opened.dobj.push({
        newText: `${test.after}\n`, baseHash: await sha256Hex(pulled), baseText: pulled, force: true, suggest: true, authorName: 'Scribe',
        reviewer: { id: 'agent-1', role: 'suggester' }, actor: { kind: 'agent', principalId: 'agent-1', sessionId: null, shareToken: null },
      });
      if (!pushed.ok || !('suggestionId' in pushed) || !pushed.suggestionId) return pushed;
      const shown = await opened.dobj.previewSuggestion({ id: pushed.suggestionId, reviewer: ADA });
      if (!shown.ok) return shown;
      hunks = (shown.hunks as Array<{ kind: string; op: string; before?: unknown; after?: unknown }>).map((hunk) => `${hunk.kind} ${hunk.op}: ${JSON.stringify(hunk.before ?? null).slice(0, 70)} -> ${JSON.stringify(hunk.after ?? null).slice(0, 70)}`);
      // T9.64: the rows the card shows, as describe.ts renders them for the card.
      say('CARD', { case: test.name.split(':')[0], config, rows: describeHunks(shown.hunks as never).map((row) => ({ kind: row.kind, text: row.text, ...(row.note ? { note: row.note } : {}) })) });
      return opened.dobj.acceptSuggestion({ id: pushed.suggestionId, reviewer: ADA, previewHash: shown.hash, digest: shown.digest });
    }
    if (form === 'push' || form === 'push-held') {
      const pulled = form === 'push-held' ? pulledEarly : await opened.dobj.exportMarkdown();
      return opened.dobj.push({ newText: `${test.after}\n`, baseHash: await sha256Hex(pulled), baseText: pulled, force: true, reviewer: ADA });
    }
    return opened.dobj.restoreVersion({ id: versionId, reviewer: ADA, base: { ...base, age: 0 } });
  });
  const landedMd = exportDocMarkdown(doc);
  let delivered = '';
  let deliverError: string | undefined;
  try {
    await settle(ben, ada);
    await settle(ada, ben);
    delivered = exportDocMarkdown(doc);
  } catch (caught) {
    deliverError = String((caught as Error).stack ?? caught).slice(0, 300);
  }
  const blocks = delivered.split('\n\n');
  say('DO', {
    case: test.name.split(':')[0], form, config,
    liveAsPlanned: liveMd === test.before, ...(form.endsWith('-held') ? { heldBeforeWrite } : {}), result, ...(hunks ? { hunks } : {}),
    landedIsTheTarget: landedMd === test.after,
    ...(deliverError ? { deliverError } : {}),
    afterDelivery: delivered,
    adaSeesTheSame: (() => { try { return exportDocMarkdown(ada.doc) === delivered; } catch (caught) { return String(caught).slice(0, 120); } })(),
    benSeesTheSame: (() => { try { return exportDocMarkdown(ben.doc) === delivered; } catch (caught) { return String(caught).slice(0, 120); } })(),
    peers: test.peers.map((needle, k) => ({ typedAfter: needle, lands: blocks.find((blockText) => blockText.includes(`PEER${k}`)) ?? 'GONE' })),
    beforeWrite,
    afterWrite: comments(doc, ids),
  });
}

const LIST_CASES: Case[] = [
  {
    name: 'L1: a dash list, its second item edited',
    before: ['Intro.', '- one item here\n- two item here', TAIL].join('\n\n'),
    after: ['Intro.', '- one item here\n- two item here, longer', TAIL].join('\n\n'),
    marks: [['one', 'one', 'one item'], ['two', 'two', 'two item']],
    peers: ['one item'],
  },
  {
    name: 'L2: a task list, its second item edited',
    before: ['Intro.', '- [ ] one item here\n- [x] two item here', TAIL].join('\n\n'),
    after: ['Intro.', '- [ ] one item here\n- [x] two item here, longer', TAIL].join('\n\n'),
    marks: [['one', 'one', 'one item'], ['two', 'two', 'two item']],
    peers: ['one item'],
  },
  {
    name: 'L3: a numbered list, its second item edited (control)',
    before: ['Intro.', '1. one item here\n2. two item here', TAIL].join('\n\n'),
    after: ['Intro.', '1. one item here\n2. two item here, longer', TAIL].join('\n\n'),
    marks: [['one', 'one', 'one item'], ['two', 'two', 'two item']],
    peers: ['one item'],
  },
];

describe('PROBE T9.58f a push into a list through the DocDO', () => {
  for (const test of LIST_CASES) {
    for (const config of ['stock', 'stock:diff:state', 'ruled:gated', 'ruled:gated:state']) {
      it(`PROBE-DOLIST ${test.name.split(':')[0]} push ${config}`, async () => {
        try {
          await drive(test, 'push', config);
        } catch (error) {
          say('DO-ERROR', { case: test.name.split(':')[0], form: 'push', config, error: String((error as Error).stack ?? error).slice(0, 500) });
        }
      });
    }
  }
});

// A file pushed as a suggestion, with nobody else touching the note: can its preview be read?
describe('PROBE T9.58f a push as a suggestion, alone in the note', () => {
  const START = ['Intro.', 'Alpha beta gamma delta epsilon.', 'Second paragraph stays.', 'Third paragraph stays.', TAIL].join('\n\n');
  const pushes: Array<[name: string, after: string]> = [
    ['one word replaced', START.replace('beta', 'BETA')],
    ['words added at two places of one paragraph, nothing removed', START.replace('Alpha', 'Alpha one').replace('delta', 'delta two')],
    ['two words replaced in one paragraph', START.replace('beta', 'BETA').replace('delta', 'DELTA')],
    ['one word replaced in each of two paragraphs', START.replace('beta', 'BETA').replace('Second', 'SECOND')],
    ['one paragraph removed', START.replace('Second paragraph stays.\n\n', '')],
    ['two paragraphs that are not neighbours removed', START.replace('Alpha beta gamma delta epsilon.\n\n', '').replace('Third paragraph stays.\n\n', '')],
    ['one paragraph rewritten whole', START.replace('Alpha beta gamma delta epsilon.', 'Nothing here is as it was before')],
    ['one paragraph reworded', `${START}\n\nSam will draft the launch note and send it to the whole team before the review on Friday.`
      .replace('Sam will draft the launch note and send it to the whole team before the review on Friday.', 'Sam drafts the launch note and sends it to the team before the Friday review.')],
    ['a word corrected and a name changed', START.replace('Alpha beta', 'Alpha betta').replace('Second paragraph', 'Second Kim paragraph')],
  ];
  const REWORDED_START = `${START}\n\nSam will draft the launch note and send it to the whole team before the review on Friday.`;
  for (const [name, after] of pushes) {
    for (const config of (process.env.PROBE_DO_SUGGEST_CONFIGS || 'stock,ruled:gated').split(',')) {
      it(`PROBE-SUGGEST-ALONE ${name} ${config}`, async () => {
        const { opened } = await note(`${name === 'one paragraph reworded' ? REWORDED_START : START}\n`);
        const out = await under(config, async () => {
          const pulled = await opened.dobj.exportMarkdown();
          const pushed = await opened.dobj.push({
            newText: `${after}\n`, baseHash: await sha256Hex(pulled), baseText: pulled, force: true, suggest: true, authorName: 'Scribe',
            reviewer: { id: 'agent-1', role: 'suggester' }, actor: { kind: 'agent', principalId: 'agent-1', sessionId: null, shareToken: null },
          });
          if (!pushed.ok || !('suggestionId' in pushed) || !pushed.suggestionId) return { pushed };
          const shown = await opened.dobj.previewSuggestion({ id: pushed.suggestionId, reviewer: ADA });
          if (!shown.ok) return { pushed: 'ok', preview: shown };
          say('CARD', { case: name, config, rows: describeHunks(shown.hunks as never).map((row) => ({ kind: row.kind, text: row.text, ...(row.note ? { note: row.note } : {}) })) });
          const accepted = await opened.dobj.acceptSuggestion({ id: pushed.suggestionId, reviewer: ADA, previewHash: shown.hash, digest: shown.digest });
          return { pushed: 'ok', preview: `ok, ${shown.hunks.length} hunks`, accepted, noteIsTheFile: exportDocMarkdown(opened.dobj.document) === after };
        });
        say('SUGGEST-ALONE', { name, config, ...out });
      });
    }
  }
});

describe('PROBE T9.58f pairing through the DocDO', () => {
  for (const test of CASES) {
    const forms = (process.env.PROBE_DO_FORMS || (test.editOnly ? 'push,restore' : 'push,restore,push-held,restore-held,suggest')).split(',') as Form[];
    for (const form of forms) {
      for (const config of test.editOnly ? EDIT_CONFIGS : CONFIGS) {
        if (form === 'suggest' && !(process.env.PROBE_DO_SUGGEST_CONFIGS || 'stock,order:diff,order:strict').split(',').includes(config)) continue;
        it(`PROBE-DO ${test.name.split(':')[0]} ${form} ${config}`, async () => {
          try {
            await drive(test, form, config);
          } catch (error) {
            say('DO-ERROR', { case: test.name.split(':')[0], form, config, error: String((error as Error).stack ?? error).slice(0, 500) });
          }
        });
      }
    }
  }
});
