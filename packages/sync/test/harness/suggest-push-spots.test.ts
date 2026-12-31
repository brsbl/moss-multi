// A `push --suggest` as the notes sync makes one (G5 d, core spots.ts): a suggestion that changes several separate
// places of one paragraph or code block can be previewed and accepted; once someone types into, deletes from or
// replaces the words it changes, or adds to or deletes from a block it removes, accept refuses it as outdated and her
// text stays; typing elsewhere, even on the same line, leaves it valid.
import { expect, it } from 'vitest';
import { sha256Hex } from '../../src/doc/bases.ts';
import { openDoc, start, type Opened } from './do-harness.ts';

const ADA = { id: 'ada', role: 'editor' as const };
const AGENT = { kind: 'agent' as const, principalId: 'agent-1', sessionId: null, shareToken: null };

async function seeded(markdown: string): Promise<Opened> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'f', ownerId: 'ada', markdown });
  return opened;
}

async function suggest(opened: Opened, edit: (text: string) => string): Promise<string> {
  const base = await opened.dobj.pullMarkdown();
  const pushed = await opened.dobj.push({
    newText: edit(base), baseHash: await sha256Hex(base), baseText: base, force: true, suggest: true, authorName: 'Notes sync',
    reviewer: { id: AGENT.principalId, role: 'suggester' }, actor: AGENT,
  });
  expect(pushed).toMatchObject({ ok: true, suggestionId: expect.any(String) });
  return (pushed as { suggestionId: string }).suggestionId;
}

/** Ada edits the note herself, as a push of her own. */
async function edit(opened: Opened, change: (text: string) => string): Promise<string> {
  const base = await opened.dobj.pullMarkdown();
  const pushed = await opened.dobj.push({ newText: change(base), baseHash: await sha256Hex(base), baseText: base, force: true, reviewer: ADA });
  expect(pushed).toMatchObject({ ok: true });
  return opened.dobj.exportMarkdown();
}

/** The card Ada reads before anyone edits: accept submits its hash and digest. */
async function card(opened: Opened, id: string): Promise<{ previewHash: string; digest: string }> {
  const preview = await opened.dobj.previewSuggestion({ id, reviewer: ADA });
  expect(preview).toMatchObject({ ok: true });
  const { hash, digest } = preview as { hash: string; digest: string };
  return { previewHash: hash, digest };
}

const accept = async (opened: Opened, id: string, read: { previewHash: string; digest: string }) =>
  opened.dobj.acceptSuggestion({ id, reviewer: ADA, ...read });

/** Ada reads the card, someone edits, Ada accepts what she read: refused as outdated, and the note is as edited. */
async function expectOutdated(opened: Opened, id: string, change: (text: string) => string, label: string): Promise<void> {
  const read = await card(opened, id);
  const typed = await edit(opened, change);
  expect(await opened.dobj.previewSuggestion({ id, reviewer: ADA }), label).toMatchObject({ ok: false, reason: 'outdated' });
  expect(await accept(opened, id, read), label).toMatchObject({ ok: false, reason: 'outdated' });
  expect(await opened.dobj.exportMarkdown(), label).toBe(typed);
}

it('a suggestion that changes two separate places of one paragraph previews and accepts', async () => {
  const opened = await seeded('Dinner at Taberna da Rua Flores, 8:30 pm with Ana.\n\nLast line.');
  const id = await suggest(opened, (text) => text.replace('Taberna da Rua Flores, 8:30 pm with Ana.', 'Ramiro, 8:30 pm with Ana (Ana booked it).'));
  expect(await accept(opened, id, await card(opened, id))).toMatchObject({ ok: true });
  expect(await opened.dobj.exportMarkdown()).toBe('Dinner at Ramiro, 8:30 pm with Ana (Ana booked it).\n\nLast line.');
});

it('typing into, deleting from or replacing the words a suggestion changes makes it outdated; her words stay', async () => {
  for (const [seed, from, to, typed] of [
    ['Dinner at 6 with Ana.', 'at 6 with', 'at 5:30 with', 'at 6:15 with'],
    ['Dinner at 6 with Ana.', 'at 6 with', 'at 5:30 with', 'at 46 with'],
    // The change is one added digit; the word it lands in is what she typed into.
    ['Total 100 kg.', '100', '1000', '2100'],
    ['Total 100 kg.', '100', '1000', '10'],
    // Letters and digits outside the Basic Multilingual Plane are one character each.
    ['Total 𝟙𝟘𝟘 kg.', '𝟙𝟘𝟘', '𝟙𝟘𝟘𝟘', '𝟚𝟙𝟘𝟘'],
  ] as const) {
    const opened = await seeded(seed);
    const id = await suggest(opened, (text) => text.replace(from, to));
    await expectOutdated(opened, id, (text) => text.replace(from, typed), typed);
  }
});

it('typing elsewhere, even on the same line or in the word beside a removed one, leaves the suggestion valid', async () => {
  for (const [seed, from, to, before, typed] of [
    ['Dinner at 6 with Ana tonight.', 'at 6 with', 'at 5:30 with', 'tonight.', 'tonight, maybe.'],
    // Han is written without spaces: each character is a word of its own, so the sentence is not one word.
    ['我们明天去北京看朋友。', '北京', '上海', '我们', '下周我们'],
    // Removing "red " changes no letter of "fox".
    ['The red fox runs.', 'red ', '', 'fox', 'foxes'],
  ] as const) {
    const opened = await seeded(seed);
    const id = await suggest(opened, (text) => text.replace(from, to));
    await edit(opened, (text) => text.replace(before, typed));
    expect(await accept(opened, id, await card(opened, id)), seed).toMatchObject({ ok: true });
    expect(await opened.dobj.exportMarkdown()).toBe(seed.replace(before, typed).replace(from, to));
  }
});

it('a suggestion on a word someone shortened before the pull stays valid', async () => {
  const opened = await seeded('Two bookings today.');
  await edit(opened, (text) => text.replace('bookings', 'booking'));
  const id = await suggest(opened, (text) => text.replace('booking', 'book'));
  expect(await accept(opened, id, await card(opened, id))).toMatchObject({ ok: true });
  expect(await opened.dobj.exportMarkdown()).toBe('Two book today.');
});

it('a suggestion that removes a paragraph is outdated once someone adds to it', async () => {
  const opened = await seeded('Keep this.\n\nDrop this line.\n\nTail.');
  const id = await suggest(opened, (text) => text.replace('Drop this line.\n\n', ''));
  await expectOutdated(opened, id, (text) => text.replace('Drop this line.', 'Drop this line. I added this.'), 'added');
});

it('a suggestion that changes more than 200 places keeps every guard', async () => {
  const words = Array.from({ length: 210 }, (_, i) => `w${i}`);
  const opened = await seeded(`${words.join(' ')}.`);
  const id = await suggest(opened, (text) => text.replace(/w(\d+)/g, 'v$1'));
  await expectOutdated(opened, id, (text) => text.replace('w137', 'w1377'), 'typed into the 138th');
});

it('a suggestion that changes two separate words of one code block previews and accepts', async () => {
  const opened = await seeded('Intro.\n\n```javascript\nconst alpha = 1;\nconst beta = 2;\n```');
  const edited = (text: string) => text.replace('alpha', 'gamma').replace('beta', 'delta');
  const expected = edited(await opened.dobj.pullMarkdown());
  const id = await suggest(opened, edited);
  expect(await accept(opened, id, await card(opened, id))).toMatchObject({ ok: true });
  expect((await opened.dobj.exportMarkdown()).trimEnd()).toBe(expected.trimEnd());
  const typed = await seeded('Intro.\n\n```javascript\nconst alpha = 1;\nconst beta = 2;\n```');
  await expectOutdated(typed, await suggest(typed, edited), (text) => text.replace('beta', 'betamax'), 'typed into a word it changes');
});

it('a suggestion that removes a code block accepts untouched, and is outdated once a line is added to it or deleted from it', async () => {
  const CODE = 'Intro.\n\n```javascript\nconst alpha = 1;\nconst beta = 2;\n```\n\nEnd.';
  const drop = (text: string) => text.replace(/```javascript[\s\S]*?```\n\n/, '');
  const untouched = await seeded(CODE);
  const kept = await suggest(untouched, drop);
  expect(await accept(untouched, kept, await card(untouched, kept)), 'untouched, it accepts').toMatchObject({ ok: true });
  expect(await untouched.dobj.exportMarkdown()).toBe('Intro.\n\nEnd.');
  for (const [label, change] of [
    ['a line added', (text: string) => text.replace('const beta = 2;', 'const beta = 2;\nconst gamma = 3;')],
    ['a line deleted', (text: string) => text.replace('const beta = 2;\n', '')],
  ] as const) {
    const opened = await seeded(CODE);
    await expectOutdated(opened, await suggest(opened, drop), change, label);
  }
});
