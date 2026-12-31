// T9.57 (docs/ARCHITECTURE.md §10.12): a delete removes what its author's copy held and nothing else. When someone
// deletes a line, a list item or a table row, converts a line to a heading, undoes, restores, accepts a suggestion or
// pushes over a block while another person's words for that block are still in flight, those words stay, on both
// copies, and the server and every client read the same note.
import { type ElementNode } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../src/doc/bases.ts';
import { captureRestoreBase } from '../../src/restore-base.ts';
import { exportDocMarkdown } from '../../src/server-doc.ts';
import { type Opened } from './do-harness.ts';
import { type LiveClient } from './live-client.ts';
import {
  $textWith, ADA_REVIEWER, edit, editorText, refusals, removeHolding, room, settle, suggestAndAccept, typeAfter,
  without, type Room, type Unit,
} from './keep-harness.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

/** What Ben types into the block while it is being removed. */
const WORDS = ' BEN WORDS';
const KEPT = WORDS.trim();

/** The server and every client read the same note, and it holds Ben's words. */
async function expectKept(opened: Opened, ...clients: LiveClient[]): Promise<string> {
  const server = await opened.dobj.exportMarkdown();
  expect(server, 'the server keeps the words').toContain(KEPT);
  for (const client of clients) {
    const who = String(client.who.id);
    expect(refusals(client.socket), `${who} is not refused`).toEqual([]);
    expect(exportDocMarkdown(client.doc), `${who} reads the server's note`).toBe(server);
    expect(editorText(client.editor), `${who}'s editor shows the words`).toContain(KEPT);
  }
  return server;
}

const LINES = 'One.\n\nTwo is here.\n\nThree.\n';

interface Case {
  markdown: string;
  /** Where Ben types. */
  needle: string;
  /** Before Ben types: what the case needs in place (a saved version, Ada's new line). */
  prepare?: (room: Room) => Promise<void>;
  /** Ada's change, made from what she held before Ben's words: kept on her side until `up`, or a server write. */
  remove: (room: Room) => Promise<void>;
  /** A server write, which runs on the server at once; otherwise Ada's own edit, sent with up(). */
  server?: boolean;
  /** What else the note must read once all is delivered. */
  after?: (markdown: string) => void;
}

/** The saved version a restore case goes back to, by room. */
const versions = new WeakMap<Opened, string>();

const remove = (unit: Unit, needle = 'Two is here.') => async ({ ada }: Room) => removeHolding(ada.editor, needle, unit);

const CASES: Record<string, Case> = {
  'deletes a line': {
    markdown: LINES,
    needle: 'Two is here.',
    remove: remove('line'),
    after: (md) => {
      expect(md).toContain('One.');
      expect(md).toContain('Three.');
    },
  },
  'deletes a list item': {
    markdown: '- alpha item\n- beta item\n- gamma item\n',
    needle: 'beta item',
    remove: remove('list item', 'beta item'),
    after: (md) => {
      expect(md).toContain('alpha item');
      expect(md).toContain('gamma item');
    },
  },
  'deletes a table row': {
    markdown: '| Name | Note |\n| --- | --- |\n| first | alpha |\n| second | omega |\n',
    needle: 'omega',
    remove: remove('table row', 'omega'),
    after: (md) => expect(md).toContain('alpha'),
  },
  'converts the line to a heading': {
    markdown: LINES,
    needle: 'Two is here.',
    remove: async ({ ada }) => edit(ada.editor, () => {
      const line = $textWith('Two is here.').getTopLevelElementOrThrow();
      const Heading = ada.editor._nodes.get('heading')!.klass as unknown as new (tag: string) => ElementNode;
      line.replace(new Heading('h2'), true);
    }),
    after: (md) => expect(md).toContain('## Two is here.'),
  },
  'undoes the line it made': {
    markdown: 'One.\n\nThree.\n',
    needle: 'Two is here.',
    prepare: async ({ ada, ben }) => {
      ada.insertParagraph('Two is here.');
      await settle(ada, ben);
    },
    remove: async ({ ada }) => {
      ada.undo.undo();
    },
  },
  'restores a version without the line': {
    markdown: 'One.\n\nThree.\n',
    needle: 'Two is here.',
    server: true,
    prepare: async ({ opened, ada, ben }) => {
      const saved = await opened.dobj.saveVersion({ name: 'V', reviewer: ADA_REVIEWER });
      if (!saved.ok) throw new Error(saved.reason);
      versions.set(opened, saved.version.id);
      ada.insertParagraph('Two is here.');
      await settle(ada, ben);
    },
    remove: async ({ opened, ada }) => {
      const base = captureRestoreBase(ada.doc, ada.payloads);
      expect(await opened.dobj.restoreVersion({ base: { ...base, age: 0 }, id: versions.get(opened)!, reviewer: ADA_REVIEWER })).toMatchObject({ ok: true });
    },
  },
  'accepts a suggestion that removes the line': {
    markdown: LINES,
    needle: 'Two is here.',
    server: true,
    remove: async ({ opened }) => suggestAndAccept(opened, (pulled) => without(pulled, 'Two is here.')),
  },
  'pushes the file without the line from the CLI': {
    markdown: LINES,
    needle: 'Two is here.',
    server: true,
    remove: async ({ opened }) => {
      const pulled = await opened.dobj.exportMarkdown();
      const pushed = await opened.dobj.push({ newText: without(pulled, 'Two is here.'), baseHash: await sha256Hex(pulled), baseText: pulled, force: true, reviewer: ADA_REVIEWER });
      expect(pushed).toMatchObject({ ok: true });
    },
  },
};

describe('the loss table: the words another person typed into a removed block stay', () => {
  for (const [name, test] of Object.entries(CASES)) {
    it(`Ada ${name} while Ben's words for it are in flight`, async () => {
      const at = await room(test.markdown);
      const { opened, ada, ben } = at;
      await test.prepare?.(at);
      typeAfter(ben.editor, test.needle, WORDS);
      await ben.settle();
      await test.remove(at);
      // Ada's change reaches the server first; Ben's words arrive after it.
      if (!test.server) await ada.up();
      await ben.up();
      await settle(ada, ben);
      await settle(ben, ada);
      const md = await expectKept(opened, ada, ben);
      test.after?.(md);
    });
  }

  for (const [name, test] of Object.entries(CASES).filter(([, test]) => !test.server)) {
    it(`Ben's words reach the server first, then Ada's change that never saw them: Ada ${name}`, async () => {
      const at = await room(test.markdown);
      const { opened, ada, ben } = at;
      await test.prepare?.(at);
      typeAfter(ben.editor, test.needle, WORDS);
      await test.remove(at);
      await ben.up();
      await ada.up();
      await settle(ada, ben);
      await settle(ben, ada);
      const md = await expectKept(opened, ada, ben);
      test.after?.(md);
    });
  }
});

