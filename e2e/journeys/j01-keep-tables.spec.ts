// j01-keep-tables: a table row, a table column, a whole table, a callout or a tab panel removed while a co-editor's
// words in it are unseen. Ben types at the end of a cell or a block with his frames held; Ada removes what holds it.
// Once his frames arrive, his words stand exactly once on both screens and after a reload, in place: the row, cell or
// block comes back holding only them.
import { columnRemoved, heldCase, removed, type HeldCase } from '../lib/keep.ts';
import { test } from '../lib/test.ts';

const TABLE = 'Intro line.\n\n| Name | Value |\n| --- | --- |\n| Alpha | 1 |\n| Beta | 2 |';
const CALLOUT = 'Intro line.\n\n```moss-callout\ninfo\nAn informational callout.\n```\n\nOutro line.';
const TABS = 'Intro line.\n\n:::tabs\n=== First\nFirst panel\n=== Second\nSecond panel\n:::\n\nOutro line.';

// journey-legs: 5
const CASES: HeldCase[] = [
  {
    name: 'she removes the table row his words are in', markdown: TABLE, target: 'Beta', act: removed('Beta', 'row'),
    acted: 'Intro line.\n\nName\n\nValue\n\nAlpha\n\n1', kept: 'Intro line.\n\nName\n\nValue\n\nAlpha\n\n1\n\n BEN typed this',
  },
  {
    name: 'she removes the table column his words are in', markdown: TABLE, target: 'Beta', act: columnRemoved('Beta'),
    acted: 'Intro line.\n\nValue\n\n1\n\n2', kept: 'Intro line.\n\nValue\n\n1\n\n BEN typed this\n\n2',
  },
  { name: 'she removes the table his words are in', markdown: TABLE, target: 'Beta', act: removed('Beta', '^table$'), acted: 'Intro line.', kept: 'Intro line.\n\n BEN typed this' },
  {
    name: 'she removes the callout his words are in', markdown: CALLOUT, target: 'informational callout', act: removed('informational callout', 'callout'),
    acted: 'Intro line.\n\nOutro line.', kept: 'Intro line.\n\n BEN typed this\n\nOutro line.',
  },
  {
    name: 'she removes the tab panel his words are in', markdown: TABS, target: 'First panel', act: removed('First panel', 'tab(?!le)'),
    acted: 'Intro line.\n\nSecond panel\n\nOutro line.', kept: 'Intro line.\n\n BEN typed this\n\nSecond panel\n\nOutro line.',
  },
];

for (const c of CASES) {
  test(`j01 keep tables: ${c.name} while they are unseen; they stand once, in place`, async ({ actors, stack }) => {
    await heldCase(actors, stack.baseUrl, c);
  });
}
