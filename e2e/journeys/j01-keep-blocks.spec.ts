// j01-keep-blocks: every other way a block goes while a co-editor's words in it are unseen. Ben types at the end of a
// block with his frames held; Ada cuts it, merges it into the line above, pastes over it, turns it into a heading,
// list, quote or code block, or removes the list item. Once his frames arrive, his words stand exactly once on both
// screens and after a reload, in the block he typed them in: it stays beside the block that took its place.
import type { Actor } from '../lib/actors.ts';
import { pastePlain } from '../lib/paste.ts';
import { heldCase, selected, type HeldCase } from '../lib/keep.ts';
import { test } from '../lib/test.ts';

const key = (name: string) => (ada: Actor) => ada.page.keyboard.press(name);
const typing = (text: string) => (ada: Actor) => ada.page.keyboard.type(text);
const LINES = 'Intro line.\n\nAlpha';
const FOUR = 'One one\n\nTwo two\n\nThree three\n\nFour four';
const LIST = '- one\n- two\n- three';
/** The old paragraph, with only his words, stays above the block Ada made of it. */
const CONVERTED = 'Intro line.\n\n BEN typed this\n\nAlpha';

// journey-legs: 8
const CASES: HeldCase[] = [
  { name: 'she cuts his line', markdown: LINES, target: 'Alpha', act: selected(['Intro line', 'end'], ['Alpha', 'end'], key('ControlOrMeta+x')), acted: 'Intro line.', kept: 'Intro line.\n\n BEN typed this' },
  { name: 'her Backspace at the start of his line merges it into the line above', markdown: LINES, target: 'Alpha', act: selected(['Alpha', 0], ['Alpha', 0], key('Backspace')), acted: 'Intro line.Alpha', kept: 'Intro line.Alpha\n\n BEN typed this' },
  {
    name: 'she pastes over several blocks, his words in a middle one', markdown: FOUR, target: 'Two two',
    act: selected(['One one', 3], ['Three three', 5], async (ada, id) => { await pastePlain(ada, id, 'PASTED'); }),
    acted: 'OnePASTED three\n\nFour four', kept: 'OnePASTED three\n\n BEN typed this\n\nFour four',
  },
  { name: 'she turns his paragraph into a heading', markdown: LINES, target: 'Alpha', act: selected(['Alpha', 0], ['Alpha', 0], typing('# ')), acted: 'Intro line.\n\nAlpha', kept: CONVERTED },
  { name: 'she turns his paragraph into a list', markdown: LINES, target: 'Alpha', act: selected(['Alpha', 0], ['Alpha', 0], typing('- ')), acted: 'Intro line.\n\nAlpha', kept: CONVERTED },
  { name: 'she turns his paragraph into a quote', markdown: LINES, target: 'Alpha', act: selected(['Alpha', 0], ['Alpha', 0], typing('> ')), acted: 'Intro line.\n\nAlpha', kept: CONVERTED },
  {
    // A code block's text reads with or without its fences, as the editor holds it.
    name: 'she turns his paragraph into a code block', markdown: LINES, target: 'Alpha', act: selected(['Alpha', 0], ['Alpha', 0], typing('``` ')),
    acted: /^Intro line\.\n\n(```\w*\n)?Alpha(\n```)?$/, kept: /^Intro line\.\n\n BEN typed this\n\n(```\w*\n)?Alpha(\n```)?$/,
  },
  { name: 'she removes his list item by a selection from the item above', markdown: LIST, target: 'two', act: selected(['one', 'end'], ['two', 'end'], key('Backspace')), acted: 'one\n\nthree', kept: 'one\n\n BEN typed this\n\nthree' },
];

for (const c of CASES) {
  test(`j01 keep blocks: ${c.name} while his words in it are unseen; they stand once, in the old block`, async ({ actors, stack }) => {
    await heldCase(actors, stack.baseUrl, c);
  });
}
