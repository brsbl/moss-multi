// A `push --suggest` as the notes sync makes one: a suggestion that changes several separate places of one paragraph
// can be previewed and accepted, and typing at a place it changes since makes it outdated instead of landing mixed with
// its words (G5 d), while typing elsewhere on the line leaves it valid.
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
  expect(await opened.dobj.exportMarkdown()).toBe('Dinner at Ramiro, 8:30 pm with Ana (Ana booked it).\n\nLast line.\n');
});

it('typing inside or against the words a suggestion replaces makes it outdated; her words stay as typed', async () => {
  for (const [typed, result] of [['at 6:15 with', 'Dinner at 6:15 with Ana.'], ['at 46 with', 'Dinner at 46 with Ana.']] as const) {
    const opened = await seeded('Dinner at 6 with Ana.');
    const id = await suggest(opened, (text) => text.replace('at 6 with', 'at 5:30 with'));
    await edit(opened, (text) => text.replace('at 6 with', typed));
    expect(await opened.dobj.previewSuggestion({ id, reviewer: ADA }), typed).toMatchObject({ ok: false, reason: 'outdated' });
    expect(await accept(opened, id)).toMatchObject({ ok: false });
    expect(await opened.dobj.exportMarkdown()).toBe(`${result}\n`);
  }
});

it('typing elsewhere on the same line leaves the suggestion valid, and accepting keeps both', async () => {
  const opened = await seeded('Dinner at 6 with Ana tonight.');
  const id = await suggest(opened, (text) => text.replace('at 6 with', 'at 5:30 with'));
  await edit(opened, (text) => text.replace('tonight.', 'tonight, maybe.'));
  expect(await accept(opened, id)).toMatchObject({ ok: true });
  expect(await opened.dobj.exportMarkdown()).toBe('Dinner at 5:30 with Ana tonight, maybe.\n');
});
