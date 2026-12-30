// A `push --suggest` as the notes sync makes one: a suggestion that changes several separate places of one paragraph
// can be previewed and accepted, and typing at a place it changes since makes it outdated instead of landing mixed with
// its words (G5 d), while typing elsewhere on the line leaves it valid. A removed paragraph and a code block too.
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
async function edit(opened: Opened, change: (text: string) => string): Promise<void> {
  const base = await opened.dobj.pullMarkdown();
  const pushed = await opened.dobj.push({
    newText: change(base), baseHash: await sha256Hex(base), baseText: base, force: true, reviewer: ADA,
  });
  expect(pushed).toMatchObject({ ok: true });
}

async function accept(opened: Opened, id: string) {
  const preview = await opened.dobj.previewSuggestion({ id, reviewer: ADA });
  if (!preview.ok || !('hunks' in preview)) return preview;
  return opened.dobj.acceptSuggestion({ id, reviewer: ADA, previewHash: preview.hash, digest: preview.digest });
}

it('a suggestion that changes two separate places of one paragraph previews and accepts', async () => {
  const opened = await seeded('Dinner at Taberna da Rua Flores, 8:30 pm with Ana.\n\nLast line.');
  const id = await suggest(opened, (text) => text.replace('Taberna da Rua Flores, 8:30 pm with Ana.', 'Ramiro, 8:30 pm with Ana (Ana booked it).'));
  expect(await accept(opened, id)).toMatchObject({ ok: true });
  expect(await opened.dobj.exportMarkdown()).toBe('Dinner at Ramiro, 8:30 pm with Ana (Ana booked it).\n\nLast line.');
});

it('typing inside or against the words a suggestion replaces makes it outdated; her words stay as typed', async () => {
  for (const [seed, from, to, typed] of [
    ['Dinner at 6 with Ana.', 'at 6 with', 'at 5:30 with', 'at 6:15 with'],
    ['Dinner at 6 with Ana.', 'at 6 with', 'at 5:30 with', 'at 46 with'],
    // The change is one added digit; the word it lands in is what she typed into.
    ['Total 100 kg.', '100', '1000', '2100'],
  ] as const) {
    const opened = await seeded(seed);
    const id = await suggest(opened, (text) => text.replace(from, to));
    await edit(opened, (text) => text.replace(from, typed));
    const result = seed.replace(from, typed);
    expect(await opened.dobj.previewSuggestion({ id, reviewer: ADA }), typed).toMatchObject({ ok: false, reason: 'outdated' });
    expect(await accept(opened, id)).toMatchObject({ ok: false });
    expect(await opened.dobj.exportMarkdown()).toBe(result);
  }
});

it('typing elsewhere on the same line leaves the suggestion valid, and accepting keeps both', async () => {
  for (const [seed, from, to, before, typed] of [
    ['Dinner at 6 with Ana tonight.', 'at 6 with', 'at 5:30 with', 'tonight.', 'tonight, maybe.'],
    // Han is written without spaces: each character is a word of its own, so the sentence is not one word.
    ['我们明天去北京看朋友。', '北京', '上海', '我们', '下周我们'],
  ] as const) {
    const opened = await seeded(seed);
    const id = await suggest(opened, (text) => text.replace(from, to));
    await edit(opened, (text) => text.replace(before, typed));
    expect(await accept(opened, id), seed).toMatchObject({ ok: true });
    expect(await opened.dobj.exportMarkdown()).toBe(seed.replace(before, typed).replace(from, to));
  }
});

it('a suggestion on a word someone shortened before the pull stays valid', async () => {
  const opened = await seeded('Two bookings today.');
  await edit(opened, (text) => text.replace('bookings', 'booking'));
  const id = await suggest(opened, (text) => text.replace('booking', 'book'));
  expect(await accept(opened, id)).toMatchObject({ ok: true });
  expect(await opened.dobj.exportMarkdown()).toBe('Two book today.');
});

it('a suggestion that removes a paragraph is outdated once someone adds to it; her sentence stays', async () => {
  const opened = await seeded('Keep this.\n\nDrop this line.\n\nTail.');
  const id = await suggest(opened, (text) => text.replace('Drop this line.\n\n', ''));
  await edit(opened, (text) => text.replace('Drop this line.', 'Drop this line. I added this.'));
  expect(await opened.dobj.previewSuggestion({ id, reviewer: ADA })).toMatchObject({ ok: false, reason: 'outdated' });
  expect(await accept(opened, id)).toMatchObject({ ok: false });
  expect(await opened.dobj.exportMarkdown()).toBe('Keep this.\n\nDrop this line. I added this.\n\nTail.');
});

it('a suggestion that changes two separate words of one code block previews and accepts', async () => {
  const opened = await seeded('Intro.\n\n```javascript\nconst alpha = 1;\nconst beta = 2;\n```');
  const edited = (text: string) => text.replace('alpha', 'gamma').replace('beta', 'delta');
  const expected = edited(await opened.dobj.pullMarkdown());
  const id = await suggest(opened, edited);
  expect(await accept(opened, id)).toMatchObject({ ok: true });
  expect((await opened.dobj.exportMarkdown()).trimEnd()).toBe(expected.trimEnd());
});

it('a suggestion that removes a code block is outdated once someone adds a line to it; her line stays', async () => {
  const CODE = 'Intro.\n\n```javascript\nconst alpha = 1;\n```\n\nEnd.';
  const drop = (text: string) => text.replace(/```javascript[\s\S]*?```\n\n/, '');
  const untouched = await seeded(CODE);
  expect(await accept(untouched, await suggest(untouched, drop)), 'untouched, it accepts').toMatchObject({ ok: true });
  expect(await untouched.dobj.exportMarkdown()).toBe('Intro.\n\nEnd.');
  const opened = await seeded(CODE);
  const id = await suggest(opened, drop);
  await edit(opened, (text) => text.replace('const alpha = 1;', 'const alpha = 1;\nconst beta = 2;'));
  const typed = await opened.dobj.exportMarkdown();
  expect(typed).toContain('const beta = 2;');
  expect(await opened.dobj.previewSuggestion({ id, reviewer: ADA })).toMatchObject({ ok: false, reason: 'outdated' });
  expect(await accept(opened, id)).toMatchObject({ ok: false });
  expect(await opened.dobj.exportMarkdown()).toBe(typed);
});
